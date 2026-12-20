package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import lombok.Getter;
import lombok.Setter;

import java.util.List;

@Getter
@Setter
public class SshRuntimeSettings implements SshSettings {
    private boolean enabled;
    private boolean dynamicNodesEnabled;
    private int controlConcurrency = 16;
    private int probeIntervalSeconds = 30;
    private List<Node> nodes = List.of();

    public void setNodes(List<Node> nodes) {
        this.nodes = List.copyOf(nodes);
    }

    public record Access(String tenantId, String actorId)
            implements SshSettings.Access {}

    public record Node(
            String nodeId,
            String displayName,
            String sshHost,
            String nodeExecutable,
            String qwenEntry,
            String stateDirectory,
            List<String> allowedRoots,
            int publicationPort,
            String qwenVersion,
            List<Access> access)
            implements SshSettings.Node {
        public Node {
            allowedRoots = allowedRoots == null ? List.of() : List.copyOf(allowedRoots);
            access = access == null ? List.of() : List.copyOf(access);
            if (qwenVersion == null || qwenVersion.isBlank()) {
                throw new IllegalArgumentException("SSH node requires a pinned qwenVersion");
            }
            new SshRuntimeNode(nodeId, displayName, sshHost, nodeExecutable,
                    qwenEntry, stateDirectory, allowedRoots, publicationPort);
        }

        public boolean admits(String tenantId, String actorId) {
            return access.contains(new Access(tenantId, actorId));
        }

        public SshRuntimeNode runtimeNode() {
            return new SshRuntimeNode(nodeId, displayName, sshHost, nodeExecutable,
                    qwenEntry, stateDirectory, allowedRoots, publicationPort);
        }
    }
}
