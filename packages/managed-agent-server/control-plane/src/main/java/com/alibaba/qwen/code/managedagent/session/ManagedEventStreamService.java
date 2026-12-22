package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionResyncRequired;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellResyncRequired;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub.Delivery;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub.Subscription;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

@Service
public class ManagedEventStreamService {
    static final String RESYNC = "agent.session.resync_required";
    // Read the Session and its Items, then resume after the Snapshot.
    static final String RESYNC_ACTION = "reload_snapshot";
    private final ManagedAgentService agentService;
    private final SessionEventHub eventHub;
    private final ExecutorService executor;
    private final Duration reconciliationInterval;
    private final Duration heartbeatInterval;
    private final Duration streamTimeout;
    private final Duration readGrantRecheckInterval;

    public ManagedEventStreamService(ManagedAgentService agentService,
            SessionEventHub eventHub, @Qualifier("managedAgentExecutor") ExecutorService executor,
            ManagedAgentSettings properties) {
        this.agentService = agentService;
        this.eventHub = eventHub;
        this.executor = executor;
        this.reconciliationInterval = properties.getEvents()
                .getPollInterval();
        this.heartbeatInterval = properties.getEvents()
                .getHeartbeatInterval();
        this.streamTimeout = properties.getEvents().getStreamTimeout();
        this.readGrantRecheckInterval = properties.getEvents()
                .getReadGrantRecheckInterval();
    }

    public SseEmitter publicStream(String tenantId, String actorId,
            String sessionId, long afterSequence) {
        SessionRecord session = agentService.requireReadableSession(
                tenantId, actorId, sessionId);
        SseEmitter emitter = emitter();
        executor.execute(() -> stream(emitter, actorId, session, afterSequence,
                agentService::publicEvent, window -> new SessionResyncRequired(
                        RESYNC, session.sessionId(), window.floorSequence(),
                        window.snapshotThroughSequence(), RESYNC_ACTION)));
        return emitter;
    }

    public SseEmitter webShellStream(String tenantId, String actorId,
            String sessionId, long afterSequence) {
        SessionRecord session = agentService.requireReadableSession(
                tenantId, actorId, sessionId);
        SseEmitter emitter = emitter();
        executor.execute(() -> stream(emitter, actorId, session, afterSequence,
                agentService::webShellEvent, window -> new WebShellResyncRequired(
                        RESYNC, session.sessionId(), window.floorSequence(),
                        window.snapshotThroughSequence(), RESYNC_ACTION)));
        return emitter;
    }

    SseEmitter emitter() {
        return new ManagedSseEmitter(streamTimeout.toMillis());
    }

    private void stream(SseEmitter emitter, String actorId,
            SessionRecord session, long initialSequence,
            Function<EventRecord, ?> eventPayload,
            Function<ReplayWindow, ?> resyncPayload) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        AtomicReference<Subscription> activeSubscription = new AtomicReference<>();
        AtomicBoolean closed = callbacks(emitter, activeSubscription);
        ReadGrant grant = new ReadGrant(emitter, closed, actorId, session);
        long sequence = initialSequence;
        long now = System.nanoTime();
        long heartbeatAt = now + heartbeatInterval.toNanos();
        long reconcileAt = now;
        try (Subscription subscription = eventHub.subscribe(tenantId,
                sessionId)) {
            activeSubscription.set(subscription);
            if (closed.get()) {
                subscription.close();
            }
            boolean reconcile = true;
            while (!closed.get()) {
                if (!grant.stillReadable()) {
                    break;
                }
                if (reconcile) {
                    List<EventRecord> events;
                    try {
                        events = agentService.streamEvents(session, sequence);
                    } catch (ReplayCursorExpired expired) {
                        resync(emitter, closed, resyncPayload.apply(expired.window()));
                        break;
                    }
                    for (EventRecord record : events) {
                        if (!grant.stillReadable()) {
                            break;
                        }
                        Object payload = eventPayload.apply(record);
                        emitter.send(SseEmitter.event()
                                .id(Long.toString(record.sequence()))
                                .name(record.type()).data(payload));
                        sequence = record.sequence();
                        if ("session.deleted".equals(record.type())) {
                            complete(emitter, closed);
                            break;
                        }
                    }
                    if (events.size() == ManagedAgentService.STREAM_PAGE) {
                        continue;
                    }
                    reconcile = false;
                    reconcileAt = System.nanoTime() + reconciliationInterval.toNanos();
                }
                if (closed.get()) {
                    break;
                }
                Delivery delivery = subscription.await(sequence,
                        waitDuration(heartbeatAt, reconcileAt));
                if (closed.get()) {
                    break;
                }
                if (delivery.overflowed()) {
                    reconcile = true;
                    continue;
                }
                for (EventRecord event : delivery.events()) {
                    if (!grant.stillReadable()) {
                        break;
                    }
                    Object payload = eventPayload.apply(event);
                    emitter.send(SseEmitter.event()
                            .id(Long.toString(event.sequence()))
                            .name(event.type()).data(payload));
                    sequence = event.sequence();
                    if ("session.deleted".equals(event.type())) {
                        complete(emitter, closed);
                        break;
                    }
                }
                if (delivery.events().isEmpty()) {
                    long current = System.nanoTime();
                    if (current - reconcileAt >= 0) {
                        reconcile = true;
                    }
                    heartbeatAt = heartbeat(emitter, heartbeatAt, current);
                }
            }
        } catch (IOException error) {
            closed.set(true);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            completeWithError(emitter, closed, error);
        } catch (RuntimeException error) {
            completeWithError(emitter, closed, error);
        }
    }

    // The frame has no id, so a reconnect does not move past the events the
    // client still lacks; the client reloads the Snapshot instead.
    private static void resync(SseEmitter emitter, AtomicBoolean closed,
            Object frame) throws IOException {
        emitter.send(SseEmitter.event().name(RESYNC).data(frame));
        complete(emitter, closed);
    }

    private Duration waitDuration(long heartbeatAt, long reconcileAt) {
        long now = System.nanoTime();
        long untilHeartbeat = Math.max(1L, heartbeatAt - now);
        long untilReconcile = Math.max(1L, reconcileAt - now);
        return Duration.ofNanos(Math.min(untilHeartbeat, untilReconcile));
    }

    private long heartbeat(SseEmitter emitter, long heartbeatAt, long now)
            throws IOException {
        if (now - heartbeatAt >= 0) {
            emitter.send(SseEmitter.event().comment("keepalive"));
            heartbeatAt = now + heartbeatInterval.toNanos();
        }
        return heartbeatAt;
    }

    private static AtomicBoolean callbacks(SseEmitter emitter,
            AtomicReference<Subscription> subscription) {
        AtomicBoolean closed = new AtomicBoolean();
        Runnable onClose = () -> {
            closed.set(true);
            Subscription active = subscription.get();
            if (active != null) {
                active.close();
            }
        };
        emitter.onCompletion(onClose);
        emitter.onTimeout(onClose);
        emitter.onError(error -> onClose.run());
        return closed;
    }

    /**
     * A stream's read grant, re-verified against the database at most once
     * per recheck interval instead of before every delivered event; a
     * revocation stops event delivery within the interval, and a
     * session.deleted event still ends the stream immediately. The recheck
     * runs when the stream loop iterates, so an idle stream closes at its
     * next wake: closure takes at most the interval plus
     * events.poll-interval.
     */
    private final class ReadGrant {
        private final SseEmitter emitter;
        private final AtomicBoolean closed;
        private final String actorId;
        private final SessionRecord session;
        // MIN_VALUE, not 0: nanoTime may be negative, and a first check must
        // always run.
        private long recheckAt = Long.MIN_VALUE;

        private ReadGrant(SseEmitter emitter, AtomicBoolean closed,
                String actorId, SessionRecord session) {
            this.emitter = emitter;
            this.closed = closed;
            this.actorId = actorId;
            this.session = session;
        }

        private boolean stillReadable() {
            long now = System.nanoTime();
            if (now < recheckAt) {
                return true;
            }
            if (ManagedEventStreamService.this.stillReadable(emitter, closed,
                    actorId, session)) {
                recheckAt = now + readGrantRecheckInterval.toNanos();
                return true;
            }
            return false;
        }
    }

    private boolean stillReadable(SseEmitter emitter, AtomicBoolean closed,
            String actorId, SessionRecord session) {
        try {
            agentService.requireReadGrant(session, actorId);
            return true;
        } catch (ManagedAgentException error) {
            if (error.getStatus() != 404) {
                throw error;
            }
            complete(emitter, closed);
            return false;
        }
    }

    private static void complete(SseEmitter emitter, AtomicBoolean closed) {
        if (closed.compareAndSet(false, true)) {
            emitter.complete();
        }
    }

    private static void completeWithError(SseEmitter emitter,
            AtomicBoolean closed, Throwable error) {
        if (closed.compareAndSet(false, true)) {
            emitter.completeWithError(error);
        }
    }
}
