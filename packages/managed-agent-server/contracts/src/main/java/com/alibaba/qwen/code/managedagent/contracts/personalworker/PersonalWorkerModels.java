package com.alibaba.qwen.code.managedagent.contracts.personalworker;

import java.util.List;
import java.util.Map;

/** Domain records and protocol constants for Personal NAT Workers. */
public final class PersonalWorkerModels {
    public static final String NODE_ACTIVE = "ACTIVE";
    public static final String NODE_REVOKED = "REVOKED";

    public static final String ONLINE = "ONLINE";
    public static final String OFFLINE = "OFFLINE";

    public static final String PAIRING_DEVICE_CODE = "DEVICE_CODE";
    public static final String PAIRING_ENROLLMENT_TOKEN = "ENROLLMENT_TOKEN";

    public static final String PAIRING_PENDING = "PENDING";
    public static final String PAIRING_APPROVED = "APPROVED";
    public static final String PAIRING_CONSUMED = "CONSUMED";
    public static final String PAIRING_DENIED = "DENIED";
    public static final String PAIRING_EXPIRED = "EXPIRED";

    public static final String REQ_QUEUED = "QUEUED";
    public static final String REQ_CLAIMED = "CLAIMED";
    public static final String REQ_ANSWERED = "ANSWERED";
    public static final String REQ_FAILED = "FAILED";
    public static final String REQ_EXPIRED = "EXPIRED";

    public static final String KIND_RUNTIME_HTTP = "RUNTIME_HTTP";
    public static final String KIND_PROVISION = "PROVISION";
    public static final String KIND_OBSERVE = "OBSERVE";
    public static final String KIND_PROBE_DIR = "PROBE_DIR";
    public static final String KIND_REGISTER_STORAGE = "REGISTER_STORAGE";

    public static final String STORAGE_KIND_PERSONAL = "PERSONAL";

    private PersonalWorkerModels() {}

    public record WorkerNode(
            String tenantId,
            String actorId,
            String nodeId,
            String displayName,
            String tokenHash,
            long tokenGeneration,
            String state,
            String onlineState,
            String connectionId,
            String agentBootId,
            String hostBootId,
            int protocolVersion,
            String clientVersion,
            String platform,
            List<String> capabilities,
            List<String> allowedRoots,
            long connectedAt,
            long lastHeartbeatAt,
            long revokedAt,
            long createdAt,
            long modifiedAt) {
        public boolean active() {
            return NODE_ACTIVE.equals(state);
        }

        public boolean online() {
            return active() && ONLINE.equals(onlineState);
        }
    }

    public record AuthenticatedWorkerNode(
            String tenantId,
            String actorId,
            String nodeId,
            long tokenGeneration) {}

    public record PairingSession(
            String pairingId,
            String kind,
            String deviceCodeHash,
            String userCodeHash,
            String tenantId,
            String actorId,
            String displayName,
            String platform,
            String clientVersion,
            int protocolVersion,
            String state,
            String nodeId,
            int attemptCount,
            long expiresAt,
            long createdAt,
            long modifiedAt) {}

    public record PairingStartResult(
            String pairingId,
            String deviceCode,
            String userCode,
            String verificationPath,
            int pollIntervalSeconds,
            long expiresAt) {}

    public record PairingPollResult(
            String status,
            String nodeId,
            String deviceToken,
            String displayName,
            long expiresAt) {}

    public record EnrollmentTokenResult(
            String pairingId,
            String enrollmentToken,
            String displayName,
            long expiresAt) {}

    public record EnrollResult(
            String nodeId,
            String deviceToken,
            String displayName,
            String tenantId,
            String actorId) {}

    public record RelayRequest(
            String tenantId,
            String nodeId,
            String requestId,
            String bindingId,
            long runtimeGeneration,
            String kind,
            String method,
            String path,
            Map<String, String> headers,
            String bodyPayload,
            String state,
            String claimedConnectionId,
            Integer responseStatus,
            Map<String, String> responseHeaders,
            String responseBody,
            String errorCode,
            long expiresAt,
            long createdAt,
            long modifiedAt) {}

    public record RelayResponse(
            String requestId,
            int status,
            Map<String, String> headers,
            String body,
            String errorCode) {
        public boolean ok() {
            return errorCode == null && status >= 200 && status < 300;
        }
    }

    public record WorkerPollCommand(
            String connectionId,
            String agentBootId,
            String hostBootId,
            int protocolVersion,
            String clientVersion,
            String platform,
            List<String> capabilities,
            List<String> allowedRoots,
            int maxItems,
            long waitMillis) {}

    public record WorkerReplyCommand(
            String connectionId,
            int status,
            Map<String, String> headers,
            String body,
            String errorCode) {}
}
