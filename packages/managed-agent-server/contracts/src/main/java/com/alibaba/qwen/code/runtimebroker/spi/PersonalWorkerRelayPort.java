package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;

import java.time.Duration;
import java.util.Map;

/**
 * Outbound relay SPI consumed by the Personal NAT Worker provisioner and
 * transport without coupling {@code runtime-broker} to Spring or JDBC.
 */
public interface PersonalWorkerRelayPort {
    WorkerNode findNode(String tenantId, String nodeId);

    PersonalWorkerStorage findStorage(String tenantId, String workspaceId, String storageId);

    RelayResponse send(
            String tenantId,
            String nodeId,
            String bindingId,
            long runtimeGeneration,
            String kind,
            String method,
            String path,
            Map<String, String> headers,
            String bodyPayload,
            Duration timeout);

    record PersonalWorkerStorage(
            String tenantId,
            String workspaceId,
            String storageId,
            String nodeId,
            String actorId,
            String canonicalRoot,
            String platform,
            String markerId) {
        @Override
        public String toString() {
            return "PersonalWorkerStorage[tenantId=" + tenantId
                    + ", workspaceId=" + workspaceId
                    + ", storageId=" + storageId
                    + ", nodeId=" + nodeId
                    + ", actorId=" + actorId
                    + ", canonicalRoot=[REDACTED]"
                    + ", platform=" + platform
                    + "]";
        }
    }
}
