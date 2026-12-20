package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore.Member;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore.NodeLoad;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.annotation.Nullable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/** Selects the least-loaded healthy compute node in a multi-node Git mirror Workspace pool. */
@Service
public class PlacementScheduler {
    static final long DEFAULT_MIN_FREE_MEM_BYTES = 2L * 1024 * 1024 * 1024;
    static final long DEFAULT_MIN_FREE_DISK_BYTES = 5L * 1024 * 1024 * 1024;
    static final long DEFAULT_PROBE_FRESHNESS_MS = 90_000L;
    static final long DEFAULT_FETCH_MIN_INTERVAL_MS = 15_000L;
    static final int DEFAULT_LOCAL_MAX_SESSIONS = 16;
    static final int DEFAULT_LOCAL_MAX_TURNS = 8;

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CandidateEvaluation(
            String nodeId,
            String memberWorkspaceId,
            boolean eligible,
            String reason,
            Double score,
            int activeSessions,
            int maxSessions,
            int activeTurns,
            int maxConcurrentTurns,
            int priorityWeight) { }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PlacementDecision(
            String poolWorkspaceId,
            String selectedNodeId,
            String selectedWorkspaceId,
            double score,
            List<CandidateEvaluation> candidates) { }

    public record BindCommand(
            String poolWorkspaceId,
            String nodeId,
            String memberWorkspaceId,
            String repoUrl,
            Integer priorityWeight) { }

    public record WorktreePlacement(
            WorkspaceSelection selection,
            String poolWorkspaceId,
            String nodeId,
            int maxSessions,
            int maxTurns,
            boolean mirrorSyncEnabled) { }

    private final WorkspacePoolStore poolStore;
    private final ComputeNodeStore nodeStore;
    private final ManagedWorkspaceRegistry workspaces;
    private final Clock clock;
    private volatile SshWorkspaceService ssh;
    private long minFreeMemBytes = DEFAULT_MIN_FREE_MEM_BYTES;
    private long minFreeDiskBytes = DEFAULT_MIN_FREE_DISK_BYTES;
    private long probeFreshnessMs = DEFAULT_PROBE_FRESHNESS_MS;
    private long fetchMinIntervalMs = DEFAULT_FETCH_MIN_INTERVAL_MS;
    private int localMaxSessions = DEFAULT_LOCAL_MAX_SESSIONS;
    private int localMaxTurns = DEFAULT_LOCAL_MAX_TURNS;

    @Autowired
    public PlacementScheduler(
            WorkspacePoolStore poolStore,
            @Nullable ComputeNodeStore nodeStore,
            ManagedWorkspaceRegistry workspaces,
            @Qualifier("managedAgentClock") Clock clock) {
        this.poolStore = poolStore;
        this.nodeStore = nodeStore;
        this.workspaces = workspaces;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Autowired(required = false)
    public void configureSsh(@Nullable SshWorkspaceService value) {
        this.ssh = value;
    }

    void configureLimits(
            long minFreeMemBytes,
            long minFreeDiskBytes,
            long probeFreshnessMs,
            long fetchMinIntervalMs,
            int localMaxSessions,
            int localMaxTurns) {
        this.minFreeMemBytes = minFreeMemBytes;
        this.minFreeDiskBytes = minFreeDiskBytes;
        this.probeFreshnessMs = probeFreshnessMs;
        this.fetchMinIntervalMs = fetchMinIntervalMs;
        this.localMaxSessions = localMaxSessions;
        this.localMaxTurns = localMaxTurns;
    }

    public List<Member> listMembers(String tenantId, String actorId, String poolWorkspaceId) {
        requireReadableWorkspace(tenantId, actorId, poolWorkspaceId);
        return poolStore.list(tenantId, poolWorkspaceId);
    }

    public Member bindMember(String tenantId, String actorId, BindCommand command) {
        requireWritableWorkspace(tenantId, actorId, command.poolWorkspaceId());
        requireWritableWorkspace(tenantId, actorId, command.memberWorkspaceId());
        String nodeId = requireCleanId(command.nodeId(), "nodeId");
        if (!WorkspacePoolStore.LOCAL_NODE_ID.equals(nodeId)) {
            Optional<ComputeNodeStore.Record> dynamicNode = nodeStore == null
                    ? Optional.empty() : nodeStore.find(tenantId, nodeId);
            if (dynamicNode.isPresent()) {
                var record = dynamicNode.get();
                if (!record.admits(tenantId, actorId)) {
                    throw new ManagedAgentException(403, "runtime_node_forbidden",
                            "Runtime node is unavailable.");
                }
                if (ComputeNodeStore.STATUS_DISABLED.equals(record.status())) {
                    throw new ManagedAgentException(409, "runtime_node_disabled",
                            "Runtime node is disabled.");
                }
            } else if (ssh != null && ssh.hasNode(nodeId)) {
                throw new ManagedAgentException(409, "runtime_node_unsupported",
                        "Static YAML compute nodes cannot be bound to a workspace pool.");
            } else {
                throw new ManagedAgentException(404, "runtime_node_not_found",
                        "Compute node was not found: " + nodeId);
            }
        }
        String workspaceNodeId = workspaces.workspaceNodeId(tenantId, command.memberWorkspaceId());
        if (!nodeId.equals(workspaceNodeId)) {
            throw new ManagedAgentException(409, "workspace_node_mismatch",
                    "Member workspace is not hosted on compute node " + nodeId + ".");
        }
        int weight = command.priorityWeight() == null ? 100 : command.priorityWeight();
        if (weight < 1 || weight > 1000) {
            throw new ManagedAgentException(400, "invalid_request",
                    "priorityWeight must be between 1 and 1000.");
        }
        String repoUrl = command.repoUrl() == null || command.repoUrl().isBlank()
                ? null : command.repoUrl().trim();
        if (repoUrl != null && repoUrl.length() > 1024) {
            throw new ManagedAgentException(400, "invalid_request", "repoUrl exceeds 1024 characters.");
        }
        String memberId = "pm_" + UUID.randomUUID().toString().replace("-", "");
        return poolStore.bind(new Member(
                tenantId,
                command.poolWorkspaceId(),
                memberId,
                nodeId,
                command.memberWorkspaceId(),
                repoUrl,
                WorkspacePoolStore.MIRROR_READY,
                weight,
                null,
                null));
    }

    public void unbindMember(String tenantId, String actorId, String poolWorkspaceId, String nodeId) {
        requireWritableWorkspace(tenantId, actorId, poolWorkspaceId);
        poolStore.unbind(tenantId, poolWorkspaceId, requireCleanId(nodeId, "nodeId"));
    }

    public Optional<PlacementDecision> select(String tenantId, String actorId, String poolWorkspaceId) {
        requireReadableWorkspace(tenantId, actorId, poolWorkspaceId);
        List<Member> members = poolStore.list(tenantId, poolWorkspaceId);
        if (members.isEmpty()) {
            return Optional.empty();
        }
        Map<String, NodeLoad> loadByNode = poolStore.activeLoadByNode(tenantId);
        Map<String, ComputeNodeStore.Record> dynamicNodes = new LinkedHashMap<>();
        if (nodeStore != null) {
            for (var record : nodeStore.list(tenantId)) {
                dynamicNodes.put(record.nodeId(), record);
            }
        }
        int maxWeight = members.stream().mapToInt(Member::priorityWeight).max().orElse(100);
        List<CandidateEvaluation> evaluations = new ArrayList<>();
        Member bestMember = null;
        CandidateEvaluation bestEval = null;

        for (Member member : members) {
            CandidateEvaluation eval = evaluateMember(
                    tenantId, actorId, member, loadByNode, dynamicNodes, maxWeight);
            evaluations.add(eval);
            if (eval.eligible() && (bestEval == null || compareCandidates(eval, bestEval) < 0)) {
                bestEval = eval;
                bestMember = member;
            }
        }
        if (bestMember == null || bestEval == null) {
            String summary = evaluations.stream()
                    .map(ev -> ev.nodeId() + "=" + ev.reason())
                    .reduce((a, b) -> a + ", " + b)
                    .orElse("empty");
            throw new ManagedAgentException(503, "compute_node_capacity_exhausted",
                    "No compute node in workspace pool has available capacity (" + summary + ").");
        }
        return Optional.of(new PlacementDecision(
                poolWorkspaceId,
                bestMember.nodeId(),
                bestMember.memberWorkspaceId(),
                bestEval.score(),
                List.copyOf(evaluations)));
    }

    public WorkspaceSelection resolveForWorktree(
            String tenantId,
            String actorId,
            WorkspaceSelection selection,
            String baseRef) {
        return placeForWorktree(tenantId, actorId, selection, baseRef).selection();
    }

    public WorktreePlacement placeForWorktree(
            String tenantId,
            String actorId,
            WorkspaceSelection selection,
            String baseRef) {
        if (selection == null) {
            return new WorktreePlacement(null, null, null, 0, 0, false);
        }
        refreshUnreadyMirrors(tenantId, actorId, selection.workspaceId());
        Optional<PlacementDecision> decision = select(tenantId, actorId, selection.workspaceId());
        if (decision.isEmpty()) {
            return new WorktreePlacement(selection, null, null, 0, 0, false);
        }
        PlacementDecision chosen = decision.get();
        Member member = poolStore.find(tenantId, selection.workspaceId(), chosen.selectedNodeId()).orElse(null);
        if (member != null) {
            refreshMirrorIfStale(tenantId, actorId, member);
        }
        boolean mirrorSyncEnabled = member != null
                && !WorkspacePoolStore.LOCAL_NODE_ID.equals(member.nodeId())
                && member.repoUrl() != null && !member.repoUrl().isBlank();
        CandidateEvaluation selected = chosen.candidates().stream()
                .filter(eval -> chosen.selectedNodeId().equals(eval.nodeId())
                        && chosen.selectedWorkspaceId().equals(eval.memberWorkspaceId()))
                .findFirst().orElse(null);
        return new WorktreePlacement(
                new WorkspaceSelection(chosen.selectedWorkspaceId(), selection.cwdRelative()),
                selection.workspaceId(),
                chosen.selectedNodeId(),
                selected == null ? 0 : selected.maxSessions(),
                selected == null ? 0 : selected.maxConcurrentTurns(),
                mirrorSyncEnabled);
    }

    private void refreshUnreadyMirrors(String tenantId, String actorId, String poolWorkspaceId) {
        List<Member> members = poolStore.list(tenantId, poolWorkspaceId);
        for (Member member : members) {
            if (WorkspacePoolStore.MIRROR_READY.equals(member.mirrorState())) {
                continue;
            }
            if (member.repoUrl() == null || member.repoUrl().isBlank()
                    || WorkspacePoolStore.LOCAL_NODE_ID.equals(member.nodeId())) {
                continue;
            }
            if (!mirrorRetryEligible(tenantId, actorId, member)) {
                continue;
            }
            try {
                refreshMirrorIfStale(tenantId, actorId, member);
            } catch (ManagedAgentException ignored) {
                // A failed refresh leaves that member ineligible; other members may still serve.
            }
        }
    }

    void refreshMirrorIfStale(String tenantId, String actorId, Member member) {
        if (member.repoUrl() == null || member.repoUrl().isBlank()) {
            return;
        }
        if (WorkspacePoolStore.LOCAL_NODE_ID.equals(member.nodeId())) {
            return;
        }
        if (!mirrorRetryEligible(tenantId, actorId, member)) {
            return;
        }
        long now = clock.millis();
        if (member.lastFetchAt() != null && now - member.lastFetchAt() < fetchMinIntervalMs) {
            return;
        }
        SshWorkspaceService service = ssh;
        if (service == null || !service.configured()) {
            return;
        }
        var grants = workspaces.findReadable(tenantId, actorId, List.of(member.memberWorkspaceId()));
        var grant = grants.get(member.memberWorkspaceId());
        if (grant == null) {
            return;
        }
        ContextBinding binding = new ContextBinding(
                tenantId, grant.workspaceId(), grant.workspaceGeneration(),
                grant.storageId(), ".", "default", 1);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("repoUrl", member.repoUrl());
        try {
            service.bootstrapWorktree(binding, "mirror-fetch", payload);
            poolStore.recordFetch(tenantId, member.poolWorkspaceId(), member.nodeId(),
                    WorkspacePoolStore.MIRROR_READY, clock.millis(), null);
        } catch (RuntimeException failure) {
            String code = failure instanceof ManagedAgentException mae ? mae.getCode() : "mirror_fetch_failed";
            poolStore.recordFetch(tenantId, member.poolWorkspaceId(), member.nodeId(),
                    WorkspacePoolStore.MIRROR_SYNC_FAILED, clock.millis(), code);
            throw new ManagedAgentException(503, code,
                    "Failed to refresh Git mirror on compute node " + member.nodeId() + ".");
        }
    }

    private boolean mirrorRetryEligible(String tenantId, String actorId, Member member) {
        if (WorkspacePoolStore.LOCAL_NODE_ID.equals(member.nodeId())) {
            return true;
        }
        if (nodeStore == null) {
            return false;
        }
        ComputeNodeStore.Record node = nodeStore.find(tenantId, member.nodeId()).orElse(null);
        return node != null && node.admits(tenantId, actorId)
                && ComputeNodeStore.STATUS_ONLINE.equals(node.status());
    }

    private CandidateEvaluation evaluateMember(
            String tenantId,
            String actorId,
            Member member,
            Map<String, NodeLoad> loadByNode,
            Map<String, ComputeNodeStore.Record> dynamicNodes,
            int maxWeight) {
        NodeLoad load = loadByNode.getOrDefault(member.nodeId(), new NodeLoad(member.nodeId(), 0, 0));
        String memberNode = workspaces.workspaceNodeId(tenantId, member.memberWorkspaceId());
        if (!member.nodeId().equals(memberNode)) {
            return ineligible(member, load, 0, 0, "workspace_node_mismatch");
        }
        if (!WorkspacePoolStore.MIRROR_READY.equals(member.mirrorState())) {
            return ineligible(member, load, 0, 0, "mirror_" + member.mirrorState().toLowerCase());
        }
        if (WorkspacePoolStore.LOCAL_NODE_ID.equals(member.nodeId())) {
            if (load.activeSessions() >= localMaxSessions || load.activeTurns() >= localMaxTurns) {
                return ineligible(member, load, localMaxSessions, localMaxTurns, "full");
            }
            double score = score(load.activeSessions(), localMaxSessions, load.activeTurns(), localMaxTurns,
                    0.5, member.priorityWeight(), maxWeight);
            return new CandidateEvaluation(member.nodeId(), member.memberWorkspaceId(), true, null, score,
                    load.activeSessions(), localMaxSessions, load.activeTurns(), localMaxTurns,
                    member.priorityWeight());
        }
        ComputeNodeStore.Record node = dynamicNodes.get(member.nodeId());
        if (node == null) {
            return ineligible(member, load, 0, 0, "offline");
        }
        if (!node.admits(tenantId, actorId)) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(), "forbidden");
        }
        if (!ComputeNodeStore.STATUS_ONLINE.equals(node.status())) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(),
                    node.status().toLowerCase());
        }
        node = refreshProbeIfStale(tenantId, actorId, node);
        if (!ComputeNodeStore.STATUS_ONLINE.equals(node.status())) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(),
                    node.status().toLowerCase());
        }
        if (load.activeSessions() >= node.maxSessions() || load.activeTurns() >= node.maxConcurrentTurns()) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(), "full");
        }
        long freeMem = longTelemetry(node.lastProbe(), "freeMemBytes");
        long totalMem = longTelemetry(node.lastProbe(), "totalMemBytes");
        long freeDisk = longTelemetry(node.lastProbe(), "totalRootFreeBytes");
        if (freeMem >= 0 && freeMem < minFreeMemBytes) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(), "low_memory");
        }
        if (freeDisk >= 0 && freeDisk < minFreeDiskBytes) {
            return ineligible(member, load, node.maxSessions(), node.maxConcurrentTurns(), "low_disk");
        }
        double memHeadroom = totalMem > 0 && freeMem >= 0
                ? Math.max(0.0, Math.min(1.0, (double) freeMem / (double) totalMem))
                : 0.5;
        double score = score(load.activeSessions(), node.maxSessions(), load.activeTurns(),
                node.maxConcurrentTurns(), memHeadroom, member.priorityWeight(), maxWeight);
        return new CandidateEvaluation(member.nodeId(), member.memberWorkspaceId(), true, null, score,
                load.activeSessions(), node.maxSessions(), load.activeTurns(), node.maxConcurrentTurns(),
                member.priorityWeight());
    }

    private ComputeNodeStore.Record refreshProbeIfStale(
            String tenantId, String actorId, ComputeNodeStore.Record node) {
        long now = clock.millis();
        if (node.lastProbeAt() != null && now - node.lastProbeAt() <= probeFreshnessMs) {
            return node;
        }
        SshWorkspaceService service = ssh;
        if (service == null || !service.configured()) {
            return node;
        }
        try {
            service.probeNode(tenantId, actorId, node.nodeId());
            return nodeStore.find(tenantId, node.nodeId()).orElse(node);
        } catch (RuntimeException ignored) {
            return nodeStore.find(tenantId, node.nodeId()).orElse(node);
        }
    }

    private void requireReadableWorkspace(String tenantId, String actorId, String workspaceId) {
        if (workspaceId == null || workspaceId.isBlank()) {
            throw new ManagedAgentException(400, "invalid_request", "workspaceId is required.");
        }
        if (workspaces.findReadable(tenantId, actorId, workspaceId) == null) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace was not found.");
        }
    }

    private void requireWritableWorkspace(String tenantId, String actorId, String workspaceId) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        if (!workspaces.accessOf(tenantId, actorId, workspaceId).canCreate()) {
            throw new ManagedAgentException(403, "workspace_forbidden",
                    "Workspace cannot be modified.");
        }
    }

    private static String requireCleanId(String value, String field) {
        if (value == null || value.isBlank() || value.length() > 128) {
            throw new ManagedAgentException(400, "invalid_request", field + " is invalid.");
        }
        return value.trim();
    }

    private static double score(
            int activeSessions,
            int maxSessions,
            int activeTurns,
            int maxTurns,
            double memHeadroom,
            int weight,
            int maxWeight) {
        double sessionHeadroom = Math.max(0.0, 1.0 - ((double) activeSessions / (double) maxSessions));
        double turnHeadroom = Math.max(0.0, 1.0 - ((double) activeTurns / (double) maxTurns));
        double normalizedWeight = maxWeight > 0 ? (double) weight / (double) maxWeight : 1.0;
        return 0.45 * turnHeadroom + 0.30 * sessionHeadroom + 0.15 * normalizedWeight + 0.10 * memHeadroom;
    }

    private static int compareCandidates(CandidateEvaluation left, CandidateEvaluation right) {
        int scoreCmp = Double.compare(right.score(), left.score());
        if (Math.abs(right.score() - left.score()) > 1e-9 && scoreCmp != 0) {
            return scoreCmp;
        }
        int weightCmp = Integer.compare(right.priorityWeight(), left.priorityWeight());
        if (weightCmp != 0) {
            return weightCmp;
        }
        return Comparator.<String>naturalOrder().compare(left.nodeId(), right.nodeId());
    }

    private static CandidateEvaluation ineligible(
            Member member, NodeLoad load, int maxSessions, int maxTurns, String reason) {
        return new CandidateEvaluation(member.nodeId(), member.memberWorkspaceId(), false, reason, null,
                load.activeSessions(), maxSessions, load.activeTurns(), maxTurns, member.priorityWeight());
    }

    private static long longTelemetry(Map<String, Object> probe, String key) {
        if (probe != null && probe.get(key) instanceof Number number) {
            return number.longValue();
        }
        return -1L;
    }
}
