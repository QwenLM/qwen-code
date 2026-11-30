package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;

import java.util.List;
import java.util.Map;

/** Exchanges for the holder of a pull-held Session, received and answered through its own work poll. */
public interface HarnessRequestStore {
    public enum State {
        PENDING, DELIVERED, ANSWERED, EXPIRED
    }

    public record Exchange(String method, String path, Map<String, String> headers, byte[] body) {
    }

    public record Reply(int status, Map<String, String> headers, byte[] body) {
    }

    public record Request(String tenantId, String sessionId, String requestId, long placementEpoch, long deadline,
            Exchange exchange) {
    }

    /** {@code delivered} is false only when no poll ever received the item, so its holder never ran it. */
    public record Outcome(State state, boolean delivered, Reply reply) {
    }

    /** Queues an exchange for the expected placement's holder until a database-time deadline. */
    public Request enqueue(Placement expected, String requestId, Exchange exchange, long timeoutMillis);

    /**
     * Hands a holder boot its pending items within their deadline, oldest first, each to one poll only. Bodies
     * stay within {@code maxBodyBytes}, except that the first item is always handed over.
     */
    public List<Request> deliver(String bootId, int limit, long maxBodyBytes);

    /** Returns delivered items that never left in a poll reply, so the boot's next poll receives them. */
    public void undeliver(String bootId, List<Request> requests);

    /** Records the holder boot's first reply to a delivered item within its deadline. */
    public boolean reply(String tenant, String requestId, String bootId, Reply reply);

    public Outcome find(String tenant, String requestId);

    /** Ends a caller's wait: an open item expires, so no later poll receives it and no reply lands. */
    public Outcome close(String tenant, String requestId);

    /** Deletes up to {@code limit} items whose retention after their deadline has passed. */
    public int sweep(int limit);
}
