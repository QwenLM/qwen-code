package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.nio.file.Path;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;

/** Merges static YAML SSH nodes with dynamically registered database compute nodes. */
public final class ComputeNodeRegistry {
    private static final Pattern NODE_ID = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    private static final Set<String> VALID_PLATFORMS = Set.of("linux", "darwin");
    private static final Set<String> MUTABLE_STATUSES = Set.of(
            ComputeNodeStore.STATUS_ONLINE,
            ComputeNodeStore.STATUS_DRAINING,
            ComputeNodeStore.STATUS_DISABLED);
    private static final int DEFAULT_MAX_SESSIONS = 16;
    private static final int DEFAULT_MAX_TURNS = 8;
    private static final int MAX_SESSIONS_LIMIT = 1024;
    private static final int MAX_TURNS_LIMIT = 512;
    private static final int MAX_LABELS = 16;
    private static final int MIN_NODE_MAJOR = 22;

    public record RegisterCommand(
            String nodeId,
            String displayName,
            String sshHost,
            String nodeExecutable,
            String qwenEntry,
            String stateDirectory,
            List<String> allowedRoots,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            Integer publicationPort,
            String qwenVersion,
            Map<String, String> labels) { }

    public record UpdateCommand(
            String nodeId,
            String displayName,
            String status,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            List<String> allowedRoots,
            Map<String, String> labels) { }

    private final Map<String, SshSettings.Node> staticNodes;
    private final SshSettings settings;
    private final ComputeNodeStore store;
    private final Clock clock;

    public ComputeNodeRegistry(
            SshSettings settings,
            ComputeNodeStore store,
            Clock clock) {
        Map<String, SshSettings.Node> catalog = new LinkedHashMap<>();
        if (settings != null && settings.getNodes() != null) {
            for (var node : settings.getNodes()) {
                catalog.put(node.nodeId(), node);
            }
        }
        this.staticNodes = Map.copyOf(catalog);
        this.settings = settings;
        this.store = store;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    public boolean isEnabled() {
        return settings != null && settings.isEnabled();
    }

    public boolean isDynamicEnabled() {
        return isEnabled() && settings.isDynamicNodesEnabled() && store != null;
    }

    public boolean isConfigured() {
        return !staticNodes.isEmpty() || (settings != null && settings.isDynamicNodesEnabled() && store != null);
    }

    public SshSettings.Node findNode(String nodeId) {
        if (nodeId == null || nodeId.isBlank()) {
            return null;
        }
        SshSettings.Node staticNode = staticNodes.get(nodeId);
        if (staticNode != null) {
            return staticNode;
        }
        if (store == null) {
            return null;
        }
        return store.findByNodeId(nodeId).map(DynamicSshNode::new).orElse(null);
    }

    public SshSettings.Node admit(String tenantId, String actorId, String nodeId) {
        if (!isConfigured() || !isEnabled()) {
            throw new ManagedAgentException(404, "ssh_runtime_disabled", "SSH Workspace registration is disabled.");
        }
        SshSettings.Node staticNode = staticNodes.get(nodeId);
        if (staticNode != null) {
            if (!staticNode.admits(tenantId, actorId)) {
                throw new ManagedAgentException(403, "runtime_node_forbidden", "Runtime node is unavailable.");
            }
            return staticNode;
        }
        if (store != null) {
            Optional<ComputeNodeStore.Record> dynamic = store.find(tenantId, nodeId);
            if (dynamic.isPresent() && dynamic.get().admits(tenantId, actorId)) {
                if (ComputeNodeStore.STATUS_DISABLED.equals(dynamic.get().status())) {
                    throw new ManagedAgentException(409, "runtime_node_disabled", "Runtime node is disabled.");
                }
                return new DynamicSshNode(dynamic.get());
            }
        }
        throw new ManagedAgentException(403, "runtime_node_forbidden", "Runtime node is unavailable.");
    }

    public List<SshWorkspaceService.NodeSummary> listSummaries(String tenantId, String actorId) {
        if (!isEnabled() || !isConfigured()) {
            return List.of();
        }
        List<SshWorkspaceService.NodeSummary> result = new ArrayList<>();
        for (SshSettings.Node node : staticNodes.values()) {
            if (node.admits(tenantId, actorId)) {
                result.add(new SshWorkspaceService.NodeSummary(
                        node.nodeId(), node.displayName(), "static", ComputeNodeStore.STATUS_ONLINE,
                        ComputeNodeStore.TRANSPORT_SSH, null, null, null, null));
            }
        }
        if (store != null && settings.isDynamicNodesEnabled()) {
            for (ComputeNodeStore.Record record : store.list(tenantId)) {
                if (record.admits(tenantId, actorId)) {
                    result.add(toSummary(record));
                }
            }
        }
        result.sort(Comparator.comparing(SshWorkspaceService.NodeSummary::nodeId));
        return List.copyOf(result);
    }

    public SshWorkspaceService.NodeSummary register(
            String tenantId,
            String actorId,
            RegisterCommand command,
            SshConnections connections) {
        requireDynamicEnabled();
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH node registration probe cannot run in a database transaction");
        }
        String nodeId = requireNodeId(command.nodeId());
        if (staticNodes.containsKey(nodeId) || store.findByNodeId(nodeId).isPresent()) {
            throw new ManagedAgentException(409, "runtime_node_conflict",
                    "A compute node with this identifier already exists.");
        }
        String displayName = normalizeDisplayName(command.displayName(), nodeId);
        String sshHost = requireSshHost(command.sshHost());
        String nodeExecutable = requireAbsolutePosixPath(command.nodeExecutable(), "nodeExecutable");
        String qwenEntry = requireAbsolutePosixPath(command.qwenEntry(), "qwenEntry");
        String stateDirectory = requireAbsolutePosixPath(command.stateDirectory(), "stateDirectory");
        List<String> allowedRoots = validateRoots(command.allowedRoots(), stateDirectory);
        int maxSessions = validateBound(command.maxSessions(), DEFAULT_MAX_SESSIONS, MAX_SESSIONS_LIMIT, "maxSessions");
        int maxTurns = validateBound(command.maxConcurrentTurns(), DEFAULT_MAX_TURNS, MAX_TURNS_LIMIT,
                "maxConcurrentTurns");
        int publicationPort = validatePublicationPort(command.publicationPort());
        String pinnedVersion = command.qwenVersion() == null || command.qwenVersion().isBlank()
                ? null : command.qwenVersion().trim();
        Map<String, String> labels = validateLabels(command.labels());

        ComputeNodeStore.TransportConfig config = new ComputeNodeStore.TransportConfig(
                sshHost, nodeExecutable, qwenEntry, stateDirectory, allowedRoots, pinnedVersion);
        ComputeNodeStore.Record created = store.create(new ComputeNodeStore.Record(
                tenantId, nodeId, displayName, ComputeNodeStore.TRANSPORT_SSH, ComputeNodeStore.STATUS_OFFLINE,
                maxSessions, maxTurns, publicationPort, config, List.of(actorId), labels,
                null, Map.of(), 1));
        try {
            Map<String, Object> telemetry = runNodeProbe(
                    new DynamicSshNode(created).runtimeNode(), pinnedVersion, connections);
            long probedAt = clock.millis();
            created = store.recordProbe(tenantId, nodeId, ComputeNodeStore.STATUS_ONLINE, probedAt, telemetry);
            return toSummary(created);
        } catch (RuntimeException failure) {
            try {
                store.delete(tenantId, nodeId);
            } catch (RuntimeException ignored) {
                // The reservation row is best-effort cleaned; probe failure wins.
            }
            if (connections != null) {
                connections.evictNode(nodeId);
            }
            throw failure;
        }
    }

    public SshWorkspaceService.NodeSummary update(
            String tenantId,
            String actorId,
            UpdateCommand command,
            SshConnections connections) {
        requireDynamicEnabled();
        String nodeId = requireNodeId(command.nodeId());
        if (staticNodes.containsKey(nodeId)) {
            throw new ManagedAgentException(409, "runtime_node_immutable",
                    "Static YAML compute nodes cannot be modified at runtime.");
        }
        ComputeNodeStore.Record existing = requireDynamicOwned(tenantId, actorId, nodeId);
        String nextName = command.displayName() == null ? null : normalizeDisplayName(command.displayName(), nodeId);
        String nextStatus = command.status() == null ? null : validateMutableStatus(command.status());
        Integer nextSessions = command.maxSessions() == null ? null
                : validateBound(command.maxSessions(), existing.maxSessions(), MAX_SESSIONS_LIMIT, "maxSessions");
        Integer nextTurns = command.maxConcurrentTurns() == null ? null
                : validateBound(command.maxConcurrentTurns(), existing.maxConcurrentTurns(), MAX_TURNS_LIMIT,
                        "maxConcurrentTurns");
        Map<String, String> nextLabels = command.labels() == null ? null : validateLabels(command.labels());

        ComputeNodeStore.TransportConfig nextConfig = null;
        boolean configChanged = false;
        if (command.allowedRoots() != null) {
            List<String> nextRoots = validateRoots(command.allowedRoots(), existing.config().stateDirectory());
            if (!rootsCover(nextRoots, existing.config().allowedRoots())
                    && store.hasActiveReferences(tenantId, nodeId)) {
                throw new ManagedAgentException(409, "runtime_node_in_use",
                        "Cannot narrow allowedRoots while the compute node still has active Workspaces.");
            }
            nextConfig = new ComputeNodeStore.TransportConfig(
                    existing.config().sshHost(),
                    existing.config().nodeExecutable(),
                    existing.config().qwenEntry(),
                    existing.config().stateDirectory(),
                    nextRoots,
                    existing.config().qwenVersion());
            configChanged = true;
        }
        ComputeNodeStore.Record updated = store.update(
                tenantId, nodeId, nextName, nextStatus, nextSessions, nextTurns, nextConfig, nextLabels);
        if (connections != null && (configChanged || ComputeNodeStore.STATUS_DISABLED.equals(nextStatus))) {
            connections.evictNode(nodeId);
        }
        return toSummary(updated);
    }

    public SshWorkspaceService.NodeSummary probe(
            String tenantId,
            String actorId,
            String nodeId,
            SshConnections connections) {
        requireDynamicEnabled();
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("SSH node probe cannot run in a database transaction");
        }
        String cleanId = requireNodeId(nodeId);
        if (staticNodes.containsKey(cleanId)) {
            throw new ManagedAgentException(409, "runtime_node_immutable",
                    "Static YAML compute nodes do not persist dynamic probe status.");
        }
        ComputeNodeStore.Record existing = requireDynamicOwned(tenantId, actorId, cleanId);
        DynamicSshNode node = new DynamicSshNode(existing);
        long now = clock.millis();
        try {
            Map<String, Object> telemetry = runNodeProbe(node.runtimeNode(), existing.config().qwenVersion(),
                    connections);
            String nextStatus = ComputeNodeStore.STATUS_OFFLINE.equals(existing.status())
                    ? ComputeNodeStore.STATUS_ONLINE : existing.status();
            return toSummary(store.recordProbe(tenantId, cleanId, nextStatus, now, telemetry));
        } catch (ManagedAgentException | RuntimeBrokerException failure) {
            String errorCode = failure instanceof ManagedAgentException mae ? mae.getCode()
                    : ((RuntimeBrokerException) failure).getCode();
            Map<String, Object> failedTelemetry = new LinkedHashMap<>();
            failedTelemetry.put("errorCode", errorCode);
            String nextStatus = ComputeNodeStore.STATUS_DISABLED.equals(existing.status())
                    || ComputeNodeStore.STATUS_DRAINING.equals(existing.status())
                    ? existing.status() : ComputeNodeStore.STATUS_OFFLINE;
            return toSummary(store.recordProbe(tenantId, cleanId, nextStatus, now, failedTelemetry));
        }
    }

    public void remove(String tenantId, String actorId, String nodeId, SshConnections connections) {
        requireDynamicEnabled();
        String cleanId = requireNodeId(nodeId);
        if (staticNodes.containsKey(cleanId)) {
            throw new ManagedAgentException(409, "runtime_node_immutable",
                    "Static YAML compute nodes cannot be removed at runtime.");
        }
        requireDynamicOwned(tenantId, actorId, cleanId);
        store.delete(tenantId, cleanId);
        if (connections != null) {
            connections.evictNode(cleanId);
        }
    }

    private void requireDynamicEnabled() {
        if (!isEnabled()) {
            throw new ManagedAgentException(404, "ssh_runtime_disabled", "SSH Workspace registration is disabled.");
        }
        if (!isDynamicEnabled()) {
            throw new ManagedAgentException(403, "dynamic_nodes_disabled",
                    "Dynamic compute node management is disabled.");
        }
    }

    private ComputeNodeStore.Record requireDynamicOwned(String tenantId, String actorId, String nodeId) {
        ComputeNodeStore.Record existing = store.find(tenantId, nodeId)
                .orElseThrow(() -> new ManagedAgentException(404, "runtime_node_not_found",
                        "Compute node was not found."));
        if (!existing.admits(tenantId, actorId)) {
            throw new ManagedAgentException(403, "runtime_node_forbidden", "Runtime node is unavailable.");
        }
        return existing;
    }

    private Map<String, Object> runNodeProbe(
            SshRuntimeNode target,
            String pinnedVersion,
            SshConnections connections) {
        if (connections == null) {
            throw new ManagedAgentException(503, "ssh_runtime_unavailable",
                    "SSH Runtime transport is not available.");
        }
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "node-probe");
        request.put("nodeId", target.nodeId());
        request.put("stateDirectory", target.stateDirectory());
        request.put("allowedRoots", target.allowedRoots());
        Map<String, Object> response = connections.bootstrap(target, request);
        String platform = stringOrNull(response.get("platform"));
        if (platform == null || !VALID_PLATFORMS.contains(platform)) {
            throw new ManagedAgentException(409, "ssh_runtime_unsupported_platform",
                    "Remote node platform must be linux or darwin.");
        }
        String nodeVersion = stringOrNull(response.get("nodeVersion"));
        if (parseNodeMajor(nodeVersion) < MIN_NODE_MAJOR) {
            throw new ManagedAgentException(409, "ssh_runtime_node_version_unsupported",
                    "Remote node must run Node.js 22 or newer.");
        }
        String qwenVersion = stringOrNull(response.get("qwenVersion"));
        if (qwenVersion == null || qwenVersion.isBlank()) {
            throw new ManagedAgentException(409, "ssh_runtime_version_mismatch",
                    "Remote node did not report a qwen-code version.");
        }
        if (pinnedVersion != null && !pinnedVersion.equals(qwenVersion)) {
            throw new ManagedAgentException(409, "ssh_runtime_version_mismatch",
                    "Remote qwen-code version does not match its pinned version.");
        }
        return sanitizeTelemetry(response, platform, nodeVersion, qwenVersion);
    }

    private static Map<String, Object> sanitizeTelemetry(
            Map<String, Object> response,
            String platform,
            String nodeVersion,
            String qwenVersion) {
        Map<String, Object> telemetry = new LinkedHashMap<>();
        telemetry.put("platform", platform);
        telemetry.put("nodeVersion", nodeVersion);
        telemetry.put("qwenVersion", qwenVersion);
        copyNumber(response, telemetry, "cpuCount");
        copyNumber(response, telemetry, "loadAvg1m");
        copyNumber(response, telemetry, "totalMemBytes");
        copyNumber(response, telemetry, "freeMemBytes");
        copyNumber(response, telemetry, "activeWorkers");
        if (response.get("roots") instanceof List<?> roots) {
            telemetry.put("rootCount", roots.size());
            long totalFree = 0L;
            boolean hasFree = false;
            for (Object entry : roots) {
                if (entry instanceof Map<?, ?> map && map.get("freeBytes") instanceof Number free) {
                    totalFree += Math.max(0L, free.longValue());
                    hasFree = true;
                }
            }
            if (hasFree) {
                telemetry.put("totalRootFreeBytes", totalFree);
            }
        }
        return telemetry;
    }

    private static void copyNumber(Map<String, Object> source, Map<String, Object> target, String key) {
        if (source.get(key) instanceof Number number) {
            target.put(key, number);
        }
    }

    private static SshWorkspaceService.NodeSummary toSummary(ComputeNodeStore.Record record) {
        Map<String, Object> telemetry = record.lastProbe().isEmpty() ? null : record.lastProbe();
        return new SshWorkspaceService.NodeSummary(
                record.nodeId(),
                record.displayName(),
                "dynamic",
                record.status(),
                record.transportKind(),
                record.maxSessions(),
                record.maxConcurrentTurns(),
                record.lastProbeAt(),
                telemetry);
    }

    private static String requireNodeId(String value) {
        if (value == null || !NODE_ID.matcher(value).matches()
                || "local".equals(value.toLowerCase(Locale.ROOT))) {
            throw new ManagedAgentException(400, "invalid_request",
                    "nodeId must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} and cannot be 'local'.");
        }
        return value;
    }

    private static String normalizeDisplayName(String displayName, String fallback) {
        String candidate = displayName == null || displayName.isBlank() ? fallback : displayName.trim();
        if (candidate.length() > 128) {
            throw new ManagedAgentException(400, "invalid_request", "displayName exceeds 128 characters.");
        }
        return candidate;
    }

    private static String requireSshHost(String value) {
        if (value == null || value.isBlank() || value.length() > 255
                || value.startsWith("-") || value.chars().anyMatch(ch -> ch <= 0x20 || ch == 0x7f)) {
            throw new ManagedAgentException(400, "invalid_request", "sshHost must be a valid SSH host or alias.");
        }
        return value;
    }

    private static String requireAbsolutePosixPath(String value, String field) {
        if (value == null || !value.startsWith("/") || value.length() > 512
                || value.indexOf('\0') >= 0 || value.indexOf('\n') >= 0 || value.indexOf('\r') >= 0) {
            throw new ManagedAgentException(400, "invalid_request",
                    field + " must be an absolute POSIX path within 512 characters.");
        }
        Path normalized = Path.of(value).normalize();
        if (!normalized.isAbsolute()) {
            throw new ManagedAgentException(400, "invalid_request", field + " must be an absolute POSIX path.");
        }
        return normalized.toString();
    }

    private static List<String> validateRoots(List<String> rawRoots, String stateDirectory) {
        if (rawRoots == null || rawRoots.isEmpty()) {
            throw new ManagedAgentException(400, "invalid_request", "allowedRoots must contain at least one path.");
        }
        Set<String> normalized = new LinkedHashSet<>();
        Path state = Path.of(stateDirectory).normalize();
        for (String raw : rawRoots) {
            String clean = requireAbsolutePosixPath(raw, "allowedRoots");
            Path root = Path.of(clean);
            if (root.startsWith(state) || state.startsWith(root)) {
                throw new ManagedAgentException(400, "invalid_request",
                        "stateDirectory and allowedRoots must not overlap.");
            }
            normalized.add(clean);
        }
        return List.copyOf(normalized);
    }

    private static boolean rootsCover(List<String> nextRoots, List<String> previousRoots) {
        for (String previous : previousRoots) {
            Path prevPath = Path.of(previous).normalize();
            boolean covered = nextRoots.stream().anyMatch(next -> prevPath.startsWith(Path.of(next).normalize()));
            if (!covered) {
                return false;
            }
        }
        return true;
    }

    private static int validateBound(Integer value, int defaultValue, int maxValue, String field) {
        int resolved = value == null ? defaultValue : value;
        if (resolved < 1 || resolved > maxValue) {
            throw new ManagedAgentException(400, "invalid_request",
                    field + " must be between 1 and " + maxValue + ".");
        }
        return resolved;
    }

    private static int validatePublicationPort(Integer value) {
        if (value == null || value == 0) {
            return 0;
        }
        if (value < 1024 || value > 65535) {
            throw new ManagedAgentException(400, "invalid_request",
                    "publicationPort must be 0 (auto) or between 1024 and 65535.");
        }
        return value;
    }

    private static String validateMutableStatus(String status) {
        if (!MUTABLE_STATUSES.contains(status)) {
            throw new ManagedAgentException(400, "invalid_request",
                    "status must be ONLINE, DRAINING, or DISABLED.");
        }
        return status;
    }

    private static Map<String, String> validateLabels(Map<String, String> raw) {
        if (raw == null || raw.isEmpty()) {
            return Map.of();
        }
        if (raw.size() > MAX_LABELS) {
            throw new ManagedAgentException(400, "invalid_request", "labels cannot exceed 16 entries.");
        }
        Map<String, String> clean = new LinkedHashMap<>();
        for (var entry : raw.entrySet()) {
            String key = entry.getKey();
            String val = entry.getValue();
            if (key == null || key.isBlank() || key.length() > 64
                    || val == null || val.length() > 128) {
                throw new ManagedAgentException(400, "invalid_request", "Invalid label key or value.");
            }
            clean.put(key.trim(), val.trim());
        }
        return Map.copyOf(clean);
    }

    private static int parseNodeMajor(String raw) {
        if (raw == null || raw.isBlank()) {
            return -1;
        }
        String trimmed = raw.startsWith("v") ? raw.substring(1) : raw;
        int dot = trimmed.indexOf('.');
        String majorPart = dot > 0 ? trimmed.substring(0, dot) : trimmed;
        try {
            return Integer.parseInt(majorPart);
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    private static String stringOrNull(Object value) {
        return value instanceof String text ? text : null;
    }

    private static final class DynamicSshNode implements SshSettings.Node {
        private final ComputeNodeStore.Record record;

        private DynamicSshNode(ComputeNodeStore.Record record) {
            this.record = record;
        }

        @Override
        public String nodeId() {
            return record.nodeId();
        }

        @Override
        public String displayName() {
            return record.displayName();
        }

        @Override
        public String sshHost() {
            return record.config().sshHost();
        }

        @Override
        public String nodeExecutable() {
            return record.config().nodeExecutable();
        }

        @Override
        public String qwenEntry() {
            return record.config().qwenEntry();
        }

        @Override
        public String stateDirectory() {
            return record.config().stateDirectory();
        }

        @Override
        public List<String> allowedRoots() {
            return record.config().allowedRoots();
        }

        @Override
        public int publicationPort() {
            return record.publicationPort();
        }

        @Override
        public String qwenVersion() {
            return record.config().qwenVersion();
        }

        @Override
        public List<? extends SshSettings.Access> access() {
            return record.allowedActors().stream()
                    .map(actor -> new DynamicAccess(record.tenantId(), actor))
                    .toList();
        }

        @Override
        public boolean admits(String tenantId, String actorId) {
            return record.admits(tenantId, actorId);
        }

        @Override
        public SshRuntimeNode runtimeNode() {
            return new SshRuntimeNode(
                    record.nodeId(),
                    record.displayName(),
                    record.config().sshHost(),
                    record.config().nodeExecutable(),
                    record.config().qwenEntry(),
                    record.config().stateDirectory(),
                    record.config().allowedRoots(),
                    record.publicationPort());
        }
    }

    private record DynamicAccess(String tenantId, String actorId) implements SshSettings.Access { }
}
