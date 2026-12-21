package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.IntStream;

/**
 * Ownership and enabled-state checks for {@code PERSONAL} workspaces in
 * {@link JdbcManagedWorkspaceRegistry}, keeping the registry class below the
 * class-size ratchet while enforcing strict actor isolation.
 */
final class PersonalWorkerWorkspaceAccessGuard {
    private static final ObjectMapper JSON = new ObjectMapper();

    private PersonalWorkerWorkspaceAccessGuard() {}

    static boolean[] eligibility(
            JdbcTemplate jdbc,
            ManagedAgentSettings properties,
            String tenantId,
            String actorId,
            List<String> storageKinds,
            List<String> storageIds,
            List<String> states,
            List<String> workspaceKinds) {
        boolean[] result = new boolean[storageKinds.size()];
        List<Integer> personalIndices = IntStream.range(0, storageKinds.size())
                .filter(index -> "PERSONAL".equals(storageKinds.get(index)))
                .boxed()
                .toList();
        if (personalIndices.isEmpty()
                || properties == null
                || !properties.getPersonalWorker().isEnabled()) {
            return result;
        }
        List<String> distinctStorageIds = personalIndices.stream()
                .map(storageIds::get)
                .distinct()
                .toList();
        String placeholders = String.join(", ", Collections.nCopies(distinctStorageIds.size(), "?"));
        List<Object> args = new ArrayList<>(distinctStorageIds.size() + 1);
        args.add(tenantId);
        args.addAll(distinctStorageIds);
        Map<String, String> storageNodes = new HashMap<>();
        jdbc.query(
                "SELECT storage_id, registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_kind = 'PERSONAL'"
                        + " AND storage_id IN (" + placeholders + ")",
                rs -> {
                    String sid = rs.getString("storage_id");
                    String regJson = rs.getString("registration_json");
                    if (regJson == null || regJson.isBlank()) {
                        return;
                    }
                    try {
                        var tree = JSON.readTree(regJson);
                        String ownerActor = tree.path("actorId").asText("");
                        String nodeId = tree.path("nodeId").asText("");
                        if (actorId.equals(ownerActor) && !nodeId.isBlank()) {
                            storageNodes.put(sid, nodeId);
                        }
                    } catch (JsonProcessingException ignored) {
                        // Malformed registration fails closed.
                    }
                },
                args.toArray());
        if (storageNodes.isEmpty()) {
            return result;
        }
        List<String> nodeIds = storageNodes.values().stream().distinct().toList();
        String nodePlaceholders = String.join(", ", Collections.nCopies(nodeIds.size(), "?"));
        List<Object> nodeArgs = new ArrayList<>(nodeIds.size() + 2);
        nodeArgs.add(tenantId);
        nodeArgs.add(actorId);
        nodeArgs.addAll(nodeIds);
        Set<String> activeNodes = new HashSet<>();
        jdbc.query(
                "SELECT node_id FROM ma_personal_worker_node"
                        + " WHERE tenant_id = ? AND actor_id = ? AND state = 'ACTIVE'"
                        + " AND node_id IN (" + nodePlaceholders + ")",
                rs -> {
                    activeNodes.add(rs.getString("node_id"));
                },
                nodeArgs.toArray());
        for (int index : personalIndices) {
            String nodeId = storageNodes.get(storageIds.get(index));
            result[index] = "ACTIVE".equals(states.get(index))
                    && "ROOT".equals(workspaceKinds.get(index))
                    && nodeId != null
                    && activeNodes.contains(nodeId);
        }
        return result;
    }

    static void requireAccess(
            JdbcTemplate jdbc,
            ManagedAgentSettings properties,
            String tenantId,
            String actorId,
            String storageId) {
        List<String> personal = jdbc.queryForList(
                "SELECT registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'PERSONAL'",
                String.class,
                tenantId,
                storageId);
        if (personal.isEmpty()) {
            return;
        }
        if (properties == null || !properties.getPersonalWorker().isEnabled()) {
            throw new ManagedAgentException(
                    409,
                    "workspace_unavailable",
                    "Personal NAT Worker support is disabled on this server.");
        }
        String nodeId;
        String ownerActorId;
        try {
            var tree = JSON.readTree(personal.getFirst());
            nodeId = tree.path("nodeId").asText("");
            ownerActorId = tree.path("actorId").asText("");
        } catch (JsonProcessingException error) {
            throw new ManagedAgentException(
                    409, "workspace_unavailable", "Workspace registration is invalid.");
        }
        if (nodeId.isBlank() || ownerActorId.isBlank()) {
            throw new ManagedAgentException(
                    409, "workspace_unavailable", "Workspace registration is invalid.");
        }
        if (!ownerActorId.equals(actorId)) {
            throw new ManagedAgentException(
                    403,
                    "personal_worker_forbidden",
                    "Personal NAT Worker workspace belongs to another actor.");
        }
        Integer active = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_personal_worker_node"
                        + " WHERE tenant_id = ? AND node_id = ? AND actor_id = ? AND state = 'ACTIVE'",
                Integer.class,
                tenantId,
                nodeId,
                actorId);
        if (active == null || active == 0) {
            throw new ManagedAgentException(
                    409,
                    "workspace_unavailable",
                    "Personal NAT Worker device is revoked or unavailable.");
        }
    }
}
