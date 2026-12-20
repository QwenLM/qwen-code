package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.AcceptanceEvidence;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore.Intent;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore.Operation;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore.Parked;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeAccess;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Clock;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * SSH Workspace registration. It is also the D7-2 evidence source for a
 * registration parked recovery_blocked: only the registration's node can say
 * whether its marker landed, and it is read, never written again.
 */
@Service
public class SshWorkspaceService implements AutoCloseable, AcceptanceEvidence,
        SshWorkspaceFiles,
        SshRuntimeAccess {
    private final ManagedAgentSettings properties;
    private final SshWorkspaceStore store;
    private final Clock clock;
    private final ComputeNodeRegistry registry;
    private final SshConnections connections;
    private final Set<String> running = ConcurrentHashMap.newKeySet();
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(2, 8, 60L, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(128), Thread.ofPlatform().daemon().name("ssh-workspace-", 0).factory());

    SshWorkspaceService(ManagedAgentSettings properties, SshWorkspaceStore store,
            SshConnections connections) {
        this(properties, store, null, connections, Clock.systemUTC());
    }

    public SshWorkspaceService(ManagedAgentSettings properties, SshWorkspaceStore store,
            @Nullable SshConnections connections, Clock clock) {
        this(properties, store, null, connections, clock);
    }

    @Autowired
    public SshWorkspaceService(ManagedAgentSettings properties, SshWorkspaceStore store,
            @Nullable ComputeNodeStore computeNodeStore,
            @Nullable SshConnections connections, @Qualifier("managedAgentClock") Clock clock) {
        this.properties = properties;
        this.store = store;
        this.connections = connections;
        this.clock = clock;
        boolean sshSelected = RuntimeBackendSelection.from(properties)
                .includes(RuntimeProviderKinds.SSH_PROCESS);
        if (sshSelected) {
            Set<String> seen = ConcurrentHashMap.newKeySet();
            for (var node : properties.getRuntimeBroker().getSsh().getNodes()) {
                if (!seen.add(node.nodeId())) {
                    throw new IllegalArgumentException("SSH node IDs must be unique");
                }
            }
        }
        this.registry = new ComputeNodeRegistry(
                sshSelected ? properties.getRuntimeBroker().getSsh() : null,
                sshSelected ? computeNodeStore : null,
                clock);
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record NodeSummary(
            String nodeId,
            String displayName,
            String source,
            String status,
            String transportKind,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            Long lastProbeAt,
            Map<String, Object> telemetry) {
        public NodeSummary(String nodeId, String displayName) {
            this(nodeId, displayName, null, null, null, null, null, null, null);
        }
    }

    public record NodePage(boolean supported, List<NodeSummary> data) {
    }

    public record Directory(String nodeId, String canonicalPath, String platform) {
    }

    public NodePage list(String tenant, String actor) {
        boolean enabled = configured() && properties.getRuntimeBroker().getSsh().isEnabled();
        return new NodePage(enabled, enabled ? registry.listSummaries(tenant, actor) : List.of());
    }

    public NodeSummary registerNode(String tenant, String actor, ComputeNodeRegistry.RegisterCommand command) {
        return registry.register(tenant, actor, command, connections);
    }

    public NodeSummary updateNode(String tenant, String actor, ComputeNodeRegistry.UpdateCommand command) {
        return registry.update(tenant, actor, command, connections);
    }

    public NodeSummary probeNode(String tenant, String actor, String nodeId) {
        return registry.probe(tenant, actor, nodeId, connections);
    }

    public void removeNode(String tenant, String actor, String nodeId) {
        registry.remove(tenant, actor, nodeId, connections);
    }

    public Directory check(String tenant, String actor, String nodeId, String path) {
        var node = admit(tenant, actor, nodeId);
        Map<String, Object> result = probe(node, path, ".");
        return new Directory(nodeId, SshWorkspaceStore.string(SshWorkspaceStore.object(result, "identity"), "root"),
                SshWorkspaceStore.string(result, "platform"));
    }

    public Operation create(String tenant, String actor, String node, String path, String name, String key) {
        Operation operation = store.replay(tenant, actor, key, node, path, name);
        if (operation == null) {
            admit(tenant, actor, node);
            operation = store.begin(tenant, actor, key, node, path, name);
        }
        schedule(tenant, actor, operation);
        return operation;
    }

    public Operation get(String tenant, String actor, String id) {
        Operation operation = store.get(tenant, actor, id);
        schedule(tenant, actor, operation);
        return operation;
    }

    public boolean configured() {
        return registry.isConfigured();
    }

    public SshConnections connections() {
        if (connections == null) {
            throw unavailable();
        }
        return connections;
    }

    public SshRuntimeNode node(String id) {
        return configuredNode(id).runtimeNode();
    }

    public boolean hasNode(String id) {
        return registry.findNode(id) != null;
    }

    public SshRuntimeStorage runtimeStorage(RuntimeScope scope) {
        return store.runtimeStorage(scope);
    }

    public SshRuntimeStorage runtimeStorage(ContextBinding binding) {
        return store.runtimeStorage(binding.getTenantId(), binding.getStorageId());
    }

    public void verify(ContextBinding binding) {
        verifyBinding(binding);
        var storage = runtimeStorage(binding);
        var result = probe(configuredNode(storage.nodeId()), storage.mountRoot(), binding.getCwdRelative());
        if (!storage.registration().get("identity").equals(result.get("identity"))
                || !storage.registration().get("marker").equals(result.get("marker"))) {
            throw unavailable();
        }
    }

    public void verifyBinding(ContextBinding binding) {
        if (!store.verify(binding)) {
            throw unavailable();
        }
        configuredNode(runtimeStorage(binding).nodeId());
    }

    @Override
    public Map<String, Object> files(ContextBinding binding, Map<String, Object> files) {
        return files(binding, null, files);
    }

    @Override
    public Map<String, Object> files(ContextBinding binding, Map<String, Object> sessionFileScope,
            Map<String, Object> files) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH file access must run outside SQL transactions");
        }
        verifyBinding(binding);
        var storage = runtimeStorage(binding);
        var node = configuredNode(storage.nodeId()).runtimeNode();
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "probe");
        request.put("nodeId", node.nodeId());
        request.put("stateDirectory", node.stateDirectory());
        request.put("root", storage.mountRoot());
        request.put("allowedRoots", node.allowedRoots());
        request.put("cwdRelative", binding.getCwdRelative());
        request.put("identity", storage.registration().get("identity"));
        request.put("marker", storage.registration().get("marker"));
        if (sessionFileScope != null) {
            request.put("sessionFileScope", sessionFileScope);
        }
        request.put("files", files);
        var result = connections().bootstrap(node, request);
        if (!storage.registration().get("qwenVersion").equals(result.get("qwenVersion"))) {
            throw unavailable();
        }
        verifyBinding(binding);
        return result;
    }

    @Override
    public FileTarget freezeFiles(ContextBinding binding) {
        return freezeFiles(binding, null);
    }

    @Override
    public FileTarget freezeFiles(ContextBinding binding, Map<String, Object> sessionFileScope) {
        verifyBinding(binding);
        var storage = runtimeStorage(binding);
        var node = configuredNode(storage.nodeId()).runtimeNode();
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "probe");
        request.put("nodeId", node.nodeId());
        request.put("stateDirectory", node.stateDirectory());
        request.put("root", storage.mountRoot());
        request.put("allowedRoots", node.allowedRoots());
        request.put("cwdRelative", binding.getCwdRelative());
        request.put("identity", storage.registration().get("identity"));
        request.put("marker", storage.registration().get("marker"));
        if (sessionFileScope != null) {
            request.put("sessionFileScope", sessionFileScope);
        }
        return new FileTarget(node, request, (String) storage.registration().get("qwenVersion"));
    }

    public Map<String, Object> bootstrapWorktree(
            ContextBinding binding, String operation, Map<String, Object> payload) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH worktree operations must run outside SQL transactions");
        }
        verifyBinding(binding);
        var storage = runtimeStorage(binding);
        var node = configuredNode(storage.nodeId()).runtimeNode();
        Map<String, Object> request = new LinkedHashMap<>();
        if (payload != null) {
            request.putAll(payload);
        }
        request.put("protocolVersion", 1);
        request.put("operation", operation);
        request.put("nodeId", node.nodeId());
        request.put("stateDirectory", node.stateDirectory());
        request.put("root", storage.mountRoot());
        request.put("allowedRoots", node.allowedRoots());
        request.put("identity", storage.registration().get("identity"));
        request.put("marker", storage.registration().get("marker"));
        return connections().bootstrap(node, request);
    }

    public Map<String, Object> upload(FileTarget target, Map<String, Object> files) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH file access must run outside SQL transactions");
        }
        if (!configuredNode(target.node().nodeId()).runtimeNode().equals(target.node())) {
            throw unavailable();
        }
        Map<String, Object> request = new LinkedHashMap<>(target.request());
        request.put("files", files);
        var result = connections().upload(target.node(), request);
        if (!target.qwenVersion().equals(result.get("qwenVersion"))) {
            throw unavailable();
        }
        return result;
    }

    private SshSettings.Node admit(String tenant, String actor, String id) {
        return registry.admit(tenant, actor, id);
    }

    private SshSettings.Node configuredNode(String id) {
        var node = registry.findNode(id);
        if (node == null) {
            throw unavailable();
        }
        return node;
    }

    private Map<String, Object> probe(SshSettings.Node node, String root, String cwd) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH probe cannot run in a database transaction");
        }
        var request = request(node, "probe");
        request.put("root", root);
        request.put("cwdRelative", cwd);
        request.put("allowedRoots", node.allowedRoots());
        var result = connections().bootstrap(node.runtimeNode(), request);
        String reportedVersion = result.get("qwenVersion") instanceof String version ? version : null;
        if (reportedVersion == null || reportedVersion.isBlank()) {
            throw new ManagedAgentException(409, "ssh_runtime_version_mismatch",
                    "Remote node did not report a qwen-code version.");
        }
        if (node.qwenVersion() != null && !node.qwenVersion().isBlank()
                && !node.qwenVersion().equals(reportedVersion)) {
            throw new ManagedAgentException(409, "ssh_runtime_version_mismatch",
                    "Remote qwen-code version does not match its pinned version.");
        }
        if (SshWorkspaceStore.string(SshWorkspaceStore.object(result, "identity"), "root").length() > 512) {
            throw new ManagedAgentException(400, "invalid_request", "Canonical Workspace path exceeds its limit.");
        }
        return result;
    }

    private void schedule(String tenant, String actor, Operation operation) {
        if (!configured() || connections == null || !List.of("pending", "running").contains(operation.status())
                || !running.add(operation.operationId())) {
            return;
        }
        try {
            executor.execute(() -> {
                try {
                    register(tenant, actor, operation.operationId());
                } finally {
                    running.remove(operation.operationId());
                }
            });
        } catch (RejectedExecutionException full) {
            running.remove(operation.operationId());
        }
    }

    private void register(String tenant, String actor, String id) {
        String owner = UUID.randomUUID().toString();
        Intent intent = store.claim(tenant, actor, id, owner);
        if (intent == null) {
            return;
        }
        try {
            var node = configuredNode(intent.nodeId());
            if (!node.admits(tenant, actor)) {
                throw unavailable();
            }
            var result = probe(node, intent.path(), ".");
            Map<String, Object> identity = SshWorkspaceStore.object(result, "identity");
            Map<String, Object> marker = new LinkedHashMap<>(identity);
            marker.put("version", 2);
            marker.put("tenantId", tenant);
            marker.put("storageId", intent.storageId());
            marker.put("registrationId", intent.registrationId());
            String reportedVersion = result.get("qwenVersion") instanceof String version ? version : "";
            String platform = result.get("platform") instanceof String value ? value : "";
            Map<String, Object> registration = Map.of("nodeId", intent.nodeId(), "platform", platform,
                    "identity", identity, "marker", marker, "qwenVersion", reportedVersion);
            if ((!intent.registration().isEmpty() && !intent.registration().equals(registration))
                    || (result.get("marker") != null && !marker.equals(result.get("marker")))) {
                throw unavailable();
            }
            store.reserve(intent, owner, registration);
            var request = request(node, "register-storage");
            request.put("identity", identity);
            request.put("marker", marker);
            request.put("allowedRoots", node.allowedRoots());
            var confirmed = connections().bootstrap(node.runtimeNode(), request);
            if (!identity.equals(confirmed.get("identity")) || !marker.equals(confirmed.get("marker"))) {
                throw unavailable();
            }
            var finalProbe = probe(node, SshWorkspaceStore.string(identity, "root"), ".");
            if (!identity.equals(finalProbe.get("identity")) || !marker.equals(finalProbe.get("marker"))) {
                throw unavailable();
            }
            store.complete(intent, owner);
        } catch (RuntimeBrokerException error) {
            store.fail(intent, owner, error.getCode(), error.isRetryable());
        } catch (ManagedAgentException error) {
            store.fail(intent, owner, error.getCode(), false);
        } catch (RuntimeException error) {
            store.fail(intent, owner, "workspace_registration_failed", false);
        }
    }

    @Override
    public String kind() {
        return SshWorkspaceStore.OPERATION;
    }

    @Override
    public List<ParkedOperation> parked(int limit) {
        return store.findParked(limit);
    }

    @Override
    public Optional<AcceptanceVerdict> read(ParkedOperation parked) {
        return store.parked(parked.tenantId(), parked.operationId()).map(this::acceptance);
    }

    /**
     * Committed when the reserved directory still stands at its root and
     * holds this registration's marker. Not committed when it was never
     * reserved (so never sent), when the root now holds another directory,
     * or when it holds no marker: the registration parked one delay after
     * its last attempt, so a register-storage still running then has ended.
     * A node that cannot be read, that no longer admits the actor, or whose
     * directory holds another registration's marker proves nothing.
     */
    private AcceptanceVerdict acceptance(Parked parked) {
        if (!configured() || connections == null) {
            return AcceptanceVerdict.unknown();
        }
        if (!parked.reserved()) {
            return AcceptanceVerdict.notCommitted(parked.failureCode());
        }
        Intent intent = parked.intent();
        SshSettings.Node node = registry.findNode(intent.nodeId());
        if (node == null || !node.admits(intent.tenantId(), intent.actorId())) {
            return AcceptanceVerdict.unknown();
        }
        Map<String, Object> identity = SshWorkspaceStore.object(intent.registration(), "identity");
        Map<String, Object> marker = SshWorkspaceStore.object(intent.registration(), "marker");
        Map<String, Object> probed = probe(node, SshWorkspaceStore.string(identity, "root"), ".");
        if (!identity.equals(probed.get("identity"))) {
            return AcceptanceVerdict.notCommitted("ssh_runtime_identity_mismatch");
        }
        if (marker.equals(probed.get("marker"))) {
            return AcceptanceVerdict.committed();
        }
        return probed.get("marker") == null ? AcceptanceVerdict.notCommitted(parked.failureCode())
                : AcceptanceVerdict.unknown();
    }

    @Override
    public boolean settle(SessionLifecycleStore ignored, ParkedOperation parked, AcceptanceVerdict verdict, long retryAt) {
        return switch (verdict.acceptance()) {
            case COMMITTED -> store.completeParked(parked.tenantId(), parked.operationId());
            case NOT_COMMITTED -> store.releaseParked(parked.tenantId(), parked.operationId(), verdict.failureCode());
            case UNKNOWN -> store.reparkParked(parked.tenantId(), parked.operationId(), retryAt - clock.millis());
        };
    }

    private static Map<String, Object> request(SshSettings.Node node, String operation) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("protocolVersion", 1);
        result.put("operation", operation);
        result.put("nodeId", node.nodeId());
        result.put("stateDirectory", node.stateDirectory());
        return result;
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "ssh_runtime_identity_mismatch", "Original SSH Workspace identity is unavailable.", false);
    }

    @Override
    @PreDestroy
    public void close() {
        executor.shutdownNow();
    }
}
