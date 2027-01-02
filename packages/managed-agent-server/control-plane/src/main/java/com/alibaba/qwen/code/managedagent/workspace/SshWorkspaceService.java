package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.AcceptanceEvidence;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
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
    private final Map<String, SshSettings.Node> nodes;
    private final SshConnections connections;
    private final Set<String> running = ConcurrentHashMap.newKeySet();
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(2, 2, 0, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(32), Thread.ofPlatform().daemon().name("ssh-workspace-", 0).factory());

    SshWorkspaceService(ManagedAgentSettings properties, SshWorkspaceStore store,
            SshConnections connections) {
        this(properties, store, connections, Clock.systemUTC());
    }

    @Autowired
    public SshWorkspaceService(ManagedAgentSettings properties, SshWorkspaceStore store,
            @Nullable SshConnections connections, @Qualifier("managedAgentClock") Clock clock) {
        this.properties = properties;
        this.store = store;
        this.connections = connections;
        this.clock = clock;
        Map<String, SshSettings.Node> catalog = new LinkedHashMap<>();
        if (RuntimeBackendSelection.from(properties)
                .includes(RuntimeProviderKinds.SSH_PROCESS)) {
            for (var node : properties.getRuntimeBroker().getSsh().getNodes()) {
                if (catalog.putIfAbsent(node.nodeId(), node) != null) {
                    throw new IllegalArgumentException("SSH node IDs must be unique");
                }
            }
        }
        this.nodes = Map.copyOf(catalog);
    }

    public record NodeSummary(String nodeId, String displayName) {
    }

    public record NodePage(boolean supported, List<NodeSummary> data) {
    }

    public record Directory(String nodeId, String canonicalPath, String platform) {
    }

    public NodePage list(String tenant, String actor) {
        boolean enabled = configured() && properties.getRuntimeBroker().getSsh().isEnabled();
        return new NodePage(enabled, enabled ? nodes.values().stream().filter(node -> node.admits(tenant, actor))
                .map(node -> new NodeSummary(node.nodeId(), node.displayName())).toList() : List.of());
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
        return !nodes.isEmpty();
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

    public SshRuntimeStorage runtimeStorage(RuntimeScope scope) {
        return store.runtimeStorage(scope);
    }

    public SshRuntimeStorage runtimeStorage(ContextBinding binding) {
        return store.runtimeStorage(binding.getTenantId(), binding.getStorageId());
    }

    public void verify(ContextBinding binding) {
        verifyBinding(binding);
        verifyStorage(runtimeStorage(binding), binding.getCwdRelative(), false);
    }

    private void verifyStorage(SshRuntimeStorage storage, String cwd, boolean readOnlyCwd) {
        var result = probe(configuredNode(storage.nodeId()), storage.mountRoot(), cwd, readOnlyCwd);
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
    public Map<String, Object> files(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> files) {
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
    public Map<String, Object> github(ContextBinding binding, Map<String, Object> github) {
        return github(binding, null, github);
    }

    @Override
    public Map<String, Object> github(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> github) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH GitHub access must run outside SQL transactions");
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
        request.put("github", github);
        var result = connections().bootstrap(node, request);
        if (!storage.registration().get("qwenVersion").equals(result.get("qwenVersion"))) {
            throw unavailable();
        }
        verifyBinding(binding);
        return result;
    }

    @Override
    public Map<String, Object> git(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> git) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH Git access must run outside SQL transactions");
        }
        var target = freezeFiles(binding, sessionFileScope);
        var request = new LinkedHashMap<>(target.request());
        request.put("git", git);
        var result = connections().bootstrap(target.node(), request);
        try {
            verifyBinding(binding);
        } catch (RuntimeBrokerException failure) {
            throw new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace file scope changed.");
        }
        if ("capabilities".equals(git.get("operation")) && Map.of("workspaceGit", 1).equals(result)) {
            var storage = runtimeStorage(binding);
            if (!target.qwenVersion().equals(configuredNode(storage.nodeId()).qwenVersion())) {
                throw unavailable();
            }
            try {
                verifyStorage(storage, binding.getCwdRelative(), true);
            } catch (ManagedAgentException failure) {
                if ("ssh_runtime_version_mismatch".equals(failure.getCode())) {
                    throw new ManagedAgentException(502, "workspace_git_unavailable", "Workspace Git worker version mismatch.");
                }
                throw failure;
            }
            return result;
        }
        if (!target.qwenVersion().equals(result.get("qwenVersion"))) {
            throw new ManagedAgentException(502, "workspace_git_unavailable", "Workspace Git worker version mismatch.");
        }
        return result;
    }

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

    public Map<String, Object> bootstrapWorktree(ContextBinding binding, String operation,
            Map<String, Object> payload) {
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
        var result = connections().bootstrap(node, request);
        if (!storage.registration().get("qwenVersion").equals(result.get("qwenVersion"))) {
            throw unavailable();
        }
        verifyBinding(binding);
        return result;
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
        if (!configured() || !properties.getRuntimeBroker().getSsh().isEnabled()) {
            throw new ManagedAgentException(404, "ssh_runtime_disabled", "SSH Workspace registration is disabled.");
        }
        SshSettings.Node node = nodes.get(id);
        if (node == null || !node.admits(tenant, actor)) {
            throw new ManagedAgentException(403, "runtime_node_forbidden", "Runtime node is unavailable.");
        }
        return node;
    }

    private SshSettings.Node configuredNode(String id) {
        var node = nodes.get(id);
        if (node == null) {
            throw unavailable();
        }
        return node;
    }

    private Map<String, Object> probe(SshSettings.Node node, String root, String cwd) {
        return probe(node, root, cwd, false);
    }

    private Map<String, Object> probe(SshSettings.Node node, String root, String cwd, boolean readOnlyCwd) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH probe cannot run in a database transaction");
        }
        var request = request(node, "probe");
        request.put("root", root);
        request.put("cwdRelative", cwd);
        if (readOnlyCwd) {
            request.put("readOnlyCwd", true);
        }
        request.put("allowedRoots", node.allowedRoots());
        var result = connections().bootstrap(node.runtimeNode(), request);
        if (!node.qwenVersion().equals(result.get("qwenVersion"))) {
            throw new ManagedAgentException(409, "ssh_runtime_version_mismatch", "Remote qwen-code version does not match its pinned version.");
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

    void register(String tenant, String actor, String id) {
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
            if (!Set.of("root", "hostId", "device", "inode", "birthTime").equals(identity.keySet())) {
                throw unavailable();
            }
            Map<String, Object> marker = new LinkedHashMap<>(identity);
            marker.put("version", 2);
            marker.put("tenantId", tenant);
            marker.put("storageId", intent.storageId());
            marker.put("registrationId", intent.registrationId());
            Map<String, Object> registration = new LinkedHashMap<>();
            registration.put("nodeId", intent.nodeId());
            if (result.get("platform") instanceof String platform && !platform.isBlank()) {
                if (platform.length() > 64) {
                    throw unavailable();
                }
                registration.put("platform", platform);
            }
            registration.put("identity", identity);
            registration.put("marker", marker);
            registration.put("qwenVersion", node.qwenVersion());
            registration = Map.copyOf(registration);
            if ((!intent.registration().isEmpty() && !sameReservation(intent.registration(), registration))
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
        SshSettings.Node node = nodes.get(intent.nodeId());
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

    private static boolean sameReservation(Map<String, Object> existing, Map<String, Object> current) {
        if (existing.equals(current)) {
            return true;
        }
        if (!existing.containsKey("platform") && current.containsKey("platform")) {
            Map<String, Object> withoutPlatform = new LinkedHashMap<>(current);
            withoutPlatform.remove("platform");
            return existing.equals(withoutPlatform);
        }
        return false;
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
