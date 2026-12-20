package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Durable registry of dynamically added remote compute nodes. */
public interface ComputeNodeStore {
    public String TRANSPORT_SSH = "SSH";
    public String STATUS_ONLINE = "ONLINE";
    public String STATUS_DRAINING = "DRAINING";
    public String STATUS_OFFLINE = "OFFLINE";
    public String STATUS_DISABLED = "DISABLED";

    public record TransportConfig(
            String sshHost,
            String nodeExecutable,
            String qwenEntry,
            String stateDirectory,
            List<String> allowedRoots,
            String qwenVersion) {
        public TransportConfig {
            allowedRoots = allowedRoots == null ? List.of() : List.copyOf(allowedRoots);
        }
    }

    public record Record(
            String tenantId,
            String nodeId,
            String displayName,
            String transportKind,
            String status,
            int maxSessions,
            int maxConcurrentTurns,
            int publicationPort,
            TransportConfig config,
            List<String> allowedActors,
            Map<String, String> labels,
            Long lastProbeAt,
            Map<String, Object> lastProbe,
            long recordVersion) {
        public Record {
            allowedActors = allowedActors == null ? List.of() : List.copyOf(allowedActors);
            labels = labels == null ? Map.of() : Map.copyOf(labels);
            lastProbe = lastProbe == null ? Map.of() : Map.copyOf(lastProbe);
        }

        public boolean admits(String tenant, String actor) {
            return tenantId.equals(tenant)
                    && (allowedActors.isEmpty() || allowedActors.contains(actor));
        }
    }

    public List<Record> list(String tenantId);

    public default List<Record> listAll() {
        return List.of();
    }

    public Optional<Record> find(String tenantId, String nodeId);

    public Optional<Record> findByNodeId(String nodeId);

    public Record create(Record record);

    public Record update(
            String tenantId,
            String nodeId,
            String displayName,
            String status,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            TransportConfig config,
            Map<String, String> labels);

    public Record recordProbe(
            String tenantId,
            String nodeId,
            String status,
            long probedAt,
            Map<String, Object> probe);

    public void delete(String tenantId, String nodeId);

    public boolean hasActiveReferences(String tenantId, String nodeId);
}
