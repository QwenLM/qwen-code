package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.NavigableMap;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

@Component
public class SessionEventHub {
    // Events kept per Session; a subscriber further behind reads the store.
    static final int CAPACITY = 512;
    private final Map<SessionKey, SessionBuffer> buffers =
            new ConcurrentHashMap<>();

    public void publish(List<EventRecord> events) {
        if (events.isEmpty()) {
            return;
        }
        EventRecord first = events.get(0);
        SessionBuffer buffer = buffers.get(new SessionKey(first.tenantId(),
                first.sessionId()));
        if (buffer != null) {
            buffer.publish(events);
        }
    }

    /** The Sessions with a subscriber on this instance. */
    public Set<SessionKey> subscribedSessions() {
        return Set.copyOf(buffers.keySet());
    }

    /**
     * Tells this instance's subscribers that the store holds events through
     * {@code lastSequence}, for commits made by another instance. Subscribers
     * re-read the store once; a tail this hub already holds is ignored.
     */
    public void notifyCommitted(SessionKey key, long lastSequence) {
        SessionBuffer buffer = buffers.get(key);
        if (buffer != null) {
            buffer.notifyCommitted(lastSequence);
        }
    }

    public Subscription subscribe(String tenantId, String sessionId) {
        SessionKey key = new SessionKey(tenantId, sessionId);
        SessionBuffer buffer = buffers.compute(key, (ignored, current) -> {
            SessionBuffer result = current == null
                    ? new SessionBuffer() : current;
            result.retain();
            return result;
        });
        return new Subscription(key, buffer);
    }

    /**
     * Events the buffer can serve after a cursor. {@code overflowed} means
     * the buffer cannot serve it, because events fell out of the buffer or
     * another instance committed events it never received, so the
     * subscriber reads the store instead.
     */
    public record Delivery(List<EventRecord> events, boolean overflowed) {
    }

    public final class Subscription implements AutoCloseable {
        private final SessionKey key;
        private final SessionBuffer buffer;
        private final AtomicBoolean closed = new AtomicBoolean();
        // Guarded by the buffer's lock.
        private long noticesSeen;

        private Subscription(SessionKey key, SessionBuffer buffer) {
            this.key = key;
            this.buffer = buffer;
            this.noticesSeen = buffer.notices();
        }

        boolean isClosed() {
            return closed.get();
        }

        public Delivery await(long afterSequence, Duration timeout)
                throws InterruptedException {
            if (closed.get()) {
                return new Delivery(List.of(), false);
            }
            return buffer.await(this, afterSequence, timeout);
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            buffer.signalClosed();
            buffers.computeIfPresent(key, (ignored, current) ->
                    current == buffer && current.release() ? null : current);
        }
    }

    private static final class SessionBuffer {
        // Object.wait pins a virtual-thread carrier on JDK 21 (compensated
        // only up to the scheduler maxPoolSize); a Condition parks instead.
        private final ReentrantLock lock = new ReentrantLock();
        private final Condition changed = lock.newCondition();
        private final NavigableMap<Long, EventRecord> events =
                new TreeMap<>();
        private int references;
        private long droppedThrough;
        // Counts store notices, so one arriving while a subscriber is not
        // waiting is still seen by its next await.
        private long notices;
        // Highest sequence announced by notifyCommitted, so stale or
        // already-buffered notices do not force a spurious store re-read.
        private long notifiedThrough;

        // Called exclusively inside buffers.compute / computeIfPresent, which
        // already serializes per key without nesting lock inside the CHM bin monitor.
        void retain() {
            references++;
        }

        boolean release() {
            references--;
            return references == 0;
        }

        long notices() {
            lock.lock();
            try {
                return notices;
            } finally {
                lock.unlock();
            }
        }

        void publish(List<EventRecord> committed) {
            lock.lock();
            try {
                publishLocked(committed);
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        void notifyCommitted(long lastSequence) {
            lock.lock();
            try {
                if (!events.isEmpty() && events.lastKey() >= lastSequence) {
                    return;
                }
                if (lastSequence <= notifiedThrough) {
                    return;
                }
                notifiedThrough = lastSequence;
                notices++;
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        private void publishLocked(List<EventRecord> committed) {
            for (EventRecord event : committed) {
                events.put(event.sequence(), event);
                if (events.size() > CAPACITY) {
                    droppedThrough = events.pollFirstEntry().getKey();
                }
            }
        }

        void signalClosed() {
            lock.lock();
            try {
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        Delivery await(Subscription subscription, long afterSequence,
                Duration timeout) throws InterruptedException {
            long remainingNanos = Math.max(1, timeout.toNanos());
            lock.lock();
            try {
                while (true) {
                    if (subscription.isClosed()) {
                        return new Delivery(List.of(), false);
                    }
                    if (subscription.noticesSeen != notices) {
                        subscription.noticesSeen = notices;
                        if (hasUnheldNotice(afterSequence)) {
                            return new Delivery(List.of(), true);
                        }
                    }
                    if (hasAfter(afterSequence)) {
                        return deliver(afterSequence);
                    }
                    if (remainingNanos <= 0) {
                        return deliver(afterSequence);
                    }
                    remainingNanos = changed.awaitNanos(remainingNanos);
                }
            } finally {
                lock.unlock();
            }
        }

        private boolean hasUnheldNotice(long afterSequence) {
            return notifiedThrough > afterSequence
                    && (events.isEmpty() || events.lastKey() < notifiedThrough);
        }

        private Delivery deliver(long afterSequence) {
            boolean overflowed = afterSequence < droppedThrough;
            List<EventRecord> available = new ArrayList<>();
            if (!overflowed) {
                long expected = afterSequence + 1;
                for (EventRecord event : events.tailMap(expected, true)
                        .values()) {
                    if (event.sequence() != expected) {
                        overflowed = true;
                        available.clear();
                        break;
                    }
                    available.add(event);
                    expected++;
                }
            }
            return new Delivery(List.copyOf(available), overflowed);
        }

        private boolean hasAfter(long sequence) {
            return droppedThrough > sequence
                    || !events.isEmpty()
                    && events.lastKey() > sequence;
        }
    }
}
