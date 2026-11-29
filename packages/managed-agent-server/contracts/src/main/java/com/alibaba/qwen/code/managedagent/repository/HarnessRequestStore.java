package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Map;

/** Placement-fenced unary exchanges waiting for a pull-held Harness. */
public interface HarnessRequestStore {
    String PENDING = "PENDING";
    String DELIVERED = "DELIVERED";
    String ANSWERED = "ANSWERED";
    String EXPIRED = "EXPIRED";
    String CREDENTIAL_UNAVAILABLE = "harness_request_credential_unavailable";
    int MAX_DELIVERY_ITEMS = 32;
    int MAX_DELIVERY_BODY_BYTES = 16 * 1024 * 1024;
    long RETENTION_MILLIS = 10 * 60_000;

    record Request(long id, String requestId, String tenantId, String sessionId, long placementEpoch,
            String holderBootId, String method, String path, Map<String, String> headers, byte[] body,
            long deadline, String state, Integer replyStatus, Map<String, String> replyHeaders,
            byte[] replyBody, Long deliveredAt, String failureCode, long createdAt, long modifiedAt) {
        public boolean wasDelivered() {
            return deliveredAt != null;
        }

        @Override
        public String toString() {
            return "Request[requestId=" + requestId + ", tenantId=" + tenantId + ", sessionId=" + sessionId
                    + ", placementEpoch=" + placementEpoch + ", holderBootId=" + holderBootId
                    + ", method=" + method + ", path=" + path + ", headers=" + headers + ", body=<redacted>"
                    + ", deadline=" + deadline + ", state=" + state + ", replyStatus=" + replyStatus
                    + ", replyHeaders=" + replyHeaders + ", replyBody=<redacted>, deliveredAt=" + deliveredAt
                    + ", failureCode=" + failureCode + ", createdAt=" + createdAt + ", modifiedAt=" + modifiedAt + "]";
        }
    }

    /** Redacts credentials, verifies the current placement, and inserts one pending exchange. */
    Request enqueue(String tenantId, String sessionId, long placementEpoch, String holderInstanceId,
            String holderBootId, String requestId, String method, String path, Map<String, String> headers,
            byte[] body, long timeoutMillis);

    List<Request> deliver(String holderInstanceId, String holderBootId);

    /** Delivers an oldest-first prefix and restores credentials in the same transaction as the CAS. */
    List<Request> deliver(String holderInstanceId, String holderBootId, int limit, long maxBodyBytes);

    Request find(String tenantId, String requestId);

    /** Settles only a delivered, unexpired request answered by its recorded holder boot. */
    boolean answer(String requestId, String holderBootId, int replyStatus,
            Map<String, String> replyHeaders, byte[] replyBody);

    int expireBefore(int limit);

    /** Deletes every request ten minutes past its deadline, regardless of its terminal state. */
    int deleteRetainedBefore(int limit);
}
