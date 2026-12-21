package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository.RegisteredPersonalWorkspace;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Probes directories on a user's Personal NAT Worker and registers them as
 * private {@code PERSONAL} Workspaces owned strictly by that actor.
 */
@Service
public class PersonalWorkerWorkspaceService {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};
    private static final Duration CONTROL_TIMEOUT = Duration.ofSeconds(30);

    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayService relayService;
    private final PersonalWorkerWorkspaceRepository workspaceRepository;
    private final ObjectMapper json;

    public PersonalWorkerWorkspaceService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayService relayService,
            PersonalWorkerWorkspaceRepository workspaceRepository,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.relayService = Objects.requireNonNull(relayService, "relayService");
        this.workspaceRepository = Objects.requireNonNull(workspaceRepository, "workspaceRepository");
        this.json = Objects.requireNonNull(json, "json");
        this.relayService.configureStorageLookup(
                (tenantId, workspaceId, storageId) -> {
                    PersonalWorkerStorage found =
                            workspaceRepository.findStorage(tenantId, workspaceId, storageId);
                    return found != null
                            ? found
                            : workspaceRepository.findStorageByWorkspace(tenantId, workspaceId);
                });
    }

    public DirectoryProbeResult checkDirectory(
            String tenantId, String actorId, String nodeId, String path) {
        WorkerNode node = nodeService.requireOwnedNode(tenantId, actorId, nodeId);
        if (!node.active()) {
            throw new ManagedAgentException(
                    404, "personal_worker_not_found", "Personal worker device was not found.");
        }
        String cleanPath = requirePath(path);
        RelayResponse reply =
                relayService.send(
                        tenantId,
                        node.nodeId(),
                        null,
                        0L,
                        PersonalWorkerModels.KIND_PROBE_DIR,
                        "POST",
                        "/probe-directory",
                        Map.of("content-type", "application/json"),
                        encode(Map.of("path", cleanPath)),
                        CONTROL_TIMEOUT);
        if (!reply.ok()) {
            throw new ManagedAgentException(
                    reply.status() >= 400 ? reply.status() : 502,
                    reply.errorCode() != null ? reply.errorCode() : "personal_worker_probe_failed",
                    "Personal worker failed to probe directory.");
        }
        Map<String, Object> body = decode(reply.body());
        return new DirectoryProbeResult(
                Boolean.TRUE.equals(body.get("exists")),
                Boolean.TRUE.equals(body.get("isDirectory")),
                Boolean.TRUE.equals(body.get("allowed")),
                asString(body.get("canonicalPath")),
                asString(body.get("reason")));
    }

    public RegisteredPersonalWorkspace registerWorkspace(
            String tenantId,
            String actorId,
            String nodeId,
            String path,
            String displayName,
            String idempotencyKey) {
        WorkerNode node = nodeService.requireOwnedNode(tenantId, actorId, nodeId);
        if (!node.active()) {
            throw new ManagedAgentException(
                    404, "personal_worker_not_found", "Personal worker device was not found.");
        }
        String cleanPath = requirePath(path);
        String cleanName =
                displayName == null || displayName.isBlank()
                        ? defaultName(cleanPath)
                        : displayName.trim();
        if (cleanName.length() > 256) {
            cleanName = cleanName.substring(0, 256);
        }
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("path", cleanPath);
        req.put("displayName", cleanName);
        RelayResponse reply =
                relayService.send(
                        tenantId,
                        node.nodeId(),
                        null,
                        0L,
                        PersonalWorkerModels.KIND_REGISTER_STORAGE,
                        "POST",
                        "/register-storage",
                        Map.of("content-type", "application/json"),
                        encode(req),
                        CONTROL_TIMEOUT);
        if (!reply.ok()) {
            throw new ManagedAgentException(
                    reply.status() >= 400 ? reply.status() : 502,
                    reply.errorCode() != null ? reply.errorCode() : "personal_worker_register_failed",
                    "Personal worker refused directory registration.");
        }
        Map<String, Object> body = decode(reply.body());
        if (!Boolean.TRUE.equals(body.get("allowed"))) {
            throw new ManagedAgentException(
                    403,
                    "local_policy_denied",
                    "Local worker policy refused directory registration.");
        }
        String canonicalRoot = asString(body.get("canonicalRoot"));
        if (canonicalRoot == null || canonicalRoot.isBlank()) {
            throw new ManagedAgentException(
                    502,
                    "personal_worker_invalid_response",
                    "Personal worker did not return a canonical root path.");
        }
        String markerId = asString(body.get("markerId"));
        return workspaceRepository.registerWorkspace(
                tenantId,
                actorId,
                node.nodeId(),
                canonicalRoot,
                cleanName,
                node.platform(),
                markerId,
                idempotencyKey);
    }

    public PersonalWorkerStorage findStorage(ContextBinding binding) {
        if (binding == null) {
            return null;
        }
        return workspaceRepository.findStorage(
                binding.getTenantId(), binding.getWorkspaceId(), binding.getStorageId());
    }

    public PersonalWorkerStorage findStorage(RuntimeScope scope, String storageId) {
        if (scope == null) {
            return null;
        }
        PersonalWorkerStorage found =
                storageId == null
                        ? null
                        : workspaceRepository.findStorage(
                                scope.getTenantId(), scope.getWorkspaceId(), storageId);
        return found != null
                ? found
                : workspaceRepository.findStorageByWorkspace(
                        scope.getTenantId(), scope.getWorkspaceId());
    }

    public boolean enabled() {
        return nodeService.enabled();
    }

    public PersonalWorkerStorage findStorageByWorkspace(String tenantId, String workspaceId) {
        if (tenantId == null || workspaceId == null) {
            return null;
        }
        return workspaceRepository.findStorageByWorkspace(tenantId, workspaceId);
    }

    public boolean isPersonalWorkspace(RuntimeScope scope) {
        return scope != null
                && workspaceRepository.findStorageByWorkspace(
                                scope.getTenantId(), scope.getWorkspaceId())
                        != null;
    }

    public boolean isPersonalBinding(ContextBinding binding) {
        return findStorage(binding) != null;
    }

    public boolean isTerminalCapable(ContextBinding binding) {
        if (!enabled()) {
            return false;
        }
        PersonalWorkerStorage storage = findStorage(binding);
        if (storage == null) {
            return false;
        }
        WorkerNode node = nodeService.findNodeForBroker(storage.tenantId(), storage.nodeId());
        return node != null
                && node.active()
                && node.online()
                && storage.actorId().equals(node.actorId())
                && node.capabilities() != null
                && node.capabilities().contains("terminal/1");
    }

    public boolean isTerminalCapableForScope(RuntimeScope scope, String storageId) {
        if (!enabled() || scope == null) {
            return false;
        }
        PersonalWorkerStorage storage = findStorage(scope, storageId);
        if (storage == null) {
            return false;
        }
        WorkerNode node = nodeService.findNodeForBroker(storage.tenantId(), storage.nodeId());
        return node != null
                && node.active()
                && node.online()
                && storage.actorId().equals(node.actorId())
                && node.capabilities() != null
                && node.capabilities().contains("terminal/1");
    }

    public boolean isUserShellCapableForScope(RuntimeScope scope, String storageId) {
        if (!enabled() || scope == null) {
            return false;
        }
        PersonalWorkerStorage storage = findStorage(scope, storageId);
        if (storage == null) {
            return false;
        }
        WorkerNode node = nodeService.findNodeForBroker(storage.tenantId(), storage.nodeId());
        return node != null
                && node.active()
                && node.online()
                && storage.actorId().equals(node.actorId())
                && node.capabilities() != null
                && (node.capabilities().contains("fg-shell/1")
                        || node.capabilities().contains("terminal/1"));
    }

    public void verifyDirectory(ContextBinding binding, String targetCwdRelative) {
        PersonalWorkerStorage storage = findStorage(binding);
        if (storage == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (!enabled()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        WorkerNode node = nodeService.findNodeForBroker(storage.tenantId(), storage.nodeId());
        if (node == null
                || !node.active()
                || !node.online()
                || !storage.actorId().equals(node.actorId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String normalized =
                targetCwdRelative == null || targetCwdRelative.isBlank()
                        ? "."
                        : targetCwdRelative.trim();
        String targetPath =
                ".".equals(normalized)
                        ? storage.canonicalRoot()
                        : (storage.canonicalRoot().endsWith("/")
                                ? storage.canonicalRoot() + normalized
                                : storage.canonicalRoot() + "/" + normalized);
        DirectoryProbeResult probe =
                checkDirectory(storage.tenantId(), storage.actorId(), storage.nodeId(), targetPath);
        if (!probe.exists()
                || !probe.isDirectory()
                || !probe.allowed()
                || !isContainedWithin(probe.canonicalPath(), storage.canonicalRoot())) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private static boolean isContainedWithin(String candidate, String root) {
        if (candidate == null || candidate.isBlank() || root == null || root.isBlank()) {
            return false;
        }
        String normRoot = root.length() > 1 && (root.endsWith("/") || root.endsWith("\\"))
                ? root.substring(0, root.length() - 1)
                : root;
        String normCandidate = candidate.length() > 1
                        && (candidate.endsWith("/") || candidate.endsWith("\\"))
                ? candidate.substring(0, candidate.length() - 1)
                : candidate;
        if (normCandidate.equals(normRoot)) {
            return true;
        }
        if ("/".equals(normRoot)) {
            return normCandidate.startsWith("/");
        }
        return normCandidate.startsWith(normRoot + "/")
                || normCandidate.startsWith(normRoot + "\\");
    }

    public PersonalWorkerStorage verifyBinding(SessionRecord session, ContextBinding binding) {
        PersonalWorkerStorage storage = findStorage(binding);
        if (storage == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (!enabled()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (session == null || !storage.tenantId().equals(session.tenantId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (session.sessionId() != null) {
            String sessionActorId =
                    workspaceRepository.findSessionActorId(session.tenantId(), session.sessionId());
            if (sessionActorId != null && !storage.actorId().equals(sessionActorId)) {
                throw WorkspaceExecutionStore.unavailable();
            }
        }
        WorkerNode node = nodeService.findNodeForBroker(storage.tenantId(), storage.nodeId());
        if (node == null || !node.active() || !storage.actorId().equals(node.actorId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return storage;
    }

    public record DirectoryProbeResult(
            boolean exists,
            boolean isDirectory,
            boolean allowed,
            String canonicalPath,
            String reason) {}

    private static String requirePath(String path) {
        if (path == null || path.isBlank() || path.length() > 1024 || path.indexOf('\0') >= 0) {
            throw new ManagedAgentException(
                    400, "invalid_request", "path must be a non-empty bounded filesystem path.");
        }
        return path.trim();
    }

    private static String defaultName(String path) {
        String trimmed = path.replaceAll("[/\\\\]+$", "");
        int slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
        String base = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
        return base.isBlank() ? "Local Workspace" : base;
    }

    private String encode(Map<String, Object> value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to serialize personal worker request", error);
        }
    }

    private Map<String, Object> decode(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        try {
            return json.readValue(raw, MAP_TYPE);
        } catch (IOException error) {
            throw new ManagedAgentException(
                    502,
                    "personal_worker_invalid_response",
                    "Personal worker returned invalid JSON.");
        }
    }

    private static String asString(Object value) {
        return value instanceof String s ? s : null;
    }
}
