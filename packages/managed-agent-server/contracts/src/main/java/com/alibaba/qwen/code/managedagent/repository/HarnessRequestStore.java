package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Exchanges for the holder of a pull-held Session, received and answered through its own work poll. An unaddressed
 * item carries Session-free work: it has no Session, epoch 0, and no holder until a capable poller receives it.
 */
public interface HarnessRequestStore {
    public enum State {
        PENDING, DELIVERED, ANSWERED, EXPIRED
    }

    public record Exchange(String method, String path, Map<String, String> headers, byte[] body) {
        private static final Pattern PROMPT = Pattern.compile("^/session/[^/?]+/prompt$");

        /** Whether the exchange admits a new Turn, which a poll that reports its Turn slots receives only into one. */
        public boolean startsTurn() {
            return "POST".equals(method) && PROMPT.matcher(path).matches();
        }
    }

    public record Reply(int status, Map<String, String> headers, byte[] body) {
    }

    /**
     * {@code sessionId} is null for an unaddressed item. {@code deadline} is database time: a pending item's queued
     * bound, or once a poll delivered a Session item, the end of its holder's time to answer.
     */
    public record Request(String tenantId, String sessionId, String requestId, long placementEpoch, long deadline,
            Exchange exchange) {
    }

    public record Key(String tenantId, String requestId) {
    }

    /**
     * {@code delivered} is false only when no poll ever received the item, so its holder never ran it.
     * {@code queueWaitMillis} and {@code executionMillis} are optional database-clock telemetry timings
     * excluded from value equality.
     */
    public record Outcome(State state, boolean delivered, Reply reply, Long queueWaitMillis, Long executionMillis) {
        public Outcome(State state, boolean delivered, Reply reply) {
            this(state, delivered, reply, null, null);
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof Outcome that
                    && state == that.state
                    && delivered == that.delivered
                    && Objects.equals(reply, that.reply);
        }

        @Override
        public int hashCode() {
            return Objects.hash(state, delivered, reply);
        }
    }

    /**
     * Queues an exchange for the expected placement's holder. It waits for a poll for {@code timeoutMillis} of
     * database time, and the poll that delivers it gives the holder {@code timeoutMillis} again to answer.
     */
    public Request enqueue(Placement expected, String requestId, Exchange exchange, long timeoutMillis);

    /** Queues Session-free work that any capable poller may receive; delivery keeps its database-time deadline. */
    public Request enqueueUnaddressed(String tenantId, String requestId, Exchange exchange, long timeoutMillis);

    /**
     * Hands a holder boot its pending items within their deadline, oldest first, each to one poll only, and restarts
     * each deadline as the holder's time to answer. Bodies stay within {@code maxBodyBytes}, except that the first
     * item is always handed over. With {@code turnSlots} set, items that start no Turn go first and at most that many
     * Turn starts follow; null hands over every kind in one order.
     */
    public List<Request> deliver(String bootId, int limit, long maxBodyBytes, Integer turnSlots);

    /** Hands a poller boot up to {@code limit} pending unaddressed items within their deadline, oldest first. */
    public List<Request> deliverUnaddressed(String bootId, int limit);

    /** Whether an unaddressed item waits for a poller. */
    public boolean hasPendingUnaddressed();

    /**
     * Returns delivered items that never left in a poll reply: the boot's next poll receives its own, and any capable
     * poller an unaddressed one.
     */
    public void undeliver(String bootId, List<Request> requests);

    /** Records the holder boot's first reply to a delivered item within its deadline. */
    public boolean reply(String tenant, String requestId, String bootId, Reply reply);

    public Outcome find(String tenant, String requestId);

    /** The time left until the item's stored deadline; not positive once it passed or the item is gone. */
    public long remainingMillis(String tenant, String requestId);

    /** Those of the given items still pending or delivered; any other has an outcome to read, or none at all. */
    public Set<Key> findOpen(Collection<Key> keys);

    /**
     * The boots among {@code bootIds} that have a pending item within its deadline, not counting Turn starts for the
     * boots in {@code full}, which have no free Turn slot.
     */
    public Set<String> findPendingBoots(Collection<String> bootIds, Collection<String> full);

    /**
     * Restarts the queued bound of a Session item still pending within its deadline, for a caller that keeps waiting;
     * false once a poll delivered it, or it closed or lapsed.
     */
    public boolean extendQueued(String tenant, String requestId);

    /** Ends a caller's wait: an open item expires, so no later poll receives it and no reply lands. */
    public Outcome close(String tenant, String requestId);

    /** Deletes up to {@code limit} items whose retention after their deadline has passed. */
    public int sweep(int limit);
}
