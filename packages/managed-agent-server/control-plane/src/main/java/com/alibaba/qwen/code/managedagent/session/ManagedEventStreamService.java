package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionResyncRequired;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellResyncRequired;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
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
        return publicStream(tenantId, null,
                actorId == null || actorId.isBlank() ? null : actorId,
                sessionId, afterSequence);
    }

    public SseEmitter publicStream(SessionPrincipal principal,
            String sessionId, long afterSequence) {
        return publicStream(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                sessionId, afterSequence);
    }

    private SseEmitter publicStream(String tenantId, SessionPrincipal principal,
            String rawActorId, String sessionId, long afterSequence) {
        SessionRecord session = principal == null
                ? agentService.requireReadableSession(tenantId, rawActorId, sessionId)
                : agentService.requireReadableSession(tenantId, principal, sessionId);
        SseEmitter emitter = emitter();
        executor.execute(() -> stream(emitter, principal, rawActorId, session,
                afterSequence,
                agentService::publicEvent, window -> new SessionResyncRequired(
                        RESYNC, session.sessionId(), window.floorSequence(),
                        window.snapshotThroughSequence(), RESYNC_ACTION)));
        return emitter;
    }

    public SseEmitter webShellStream(String tenantId, String actorId,
            String sessionId, long afterSequence) {
        return webShellStream(tenantId, null,
                actorId == null || actorId.isBlank() ? null : actorId,
                sessionId, afterSequence);
    }

    public SseEmitter webShellStream(SessionPrincipal principal,
            String sessionId, long afterSequence) {
        return webShellStream(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                sessionId, afterSequence);
    }

    private SseEmitter webShellStream(String tenantId, SessionPrincipal principal,
            String rawActorId, String sessionId, long afterSequence) {
        SessionRecord session = principal == null
                ? agentService.requireReadableSession(tenantId, rawActorId, sessionId)
                : agentService.requireReadableSession(tenantId, principal, sessionId);
        SseEmitter emitter = emitter();
        executor.execute(() -> stream(emitter, principal, rawActorId, session,
                afterSequence,
                agentService::webShellEvent, window -> new WebShellResyncRequired(
                        RESYNC, session.sessionId(), window.floorSequence(),
                        window.snapshotThroughSequence(), RESYNC_ACTION)));
        return emitter;
    }

    SseEmitter emitter() {
        return new ManagedSseEmitter(streamTimeout.toMillis());
    }

    private void stream(SseEmitter emitter, SessionPrincipal principal,
            String rawActorId, SessionRecord session, long initialSequence,
            Function<EventRecord, ?> eventPayload,
            Function<ReplayWindow, ?> resyncPayload) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        AtomicBoolean closed = callbacks(emitter);
        ReadGrant grant = new ReadGrant(emitter, closed, principal, rawActorId, session);
        long sequence = initialSequence;
        long heartbeatAt = System.nanoTime()
                + heartbeatInterval.toNanos();
        try (Subscription subscription = eventHub.subscribe(tenantId,
                sessionId)) {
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
                        Object payload = eventPayload.apply(record);
                        if (!grant.stillReadable()) {
                            break;
                        }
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
                }
                if (closed.get()) {
                    break;
                }
                Delivery delivery = subscription.await(sequence,
                        waitDuration(heartbeatAt));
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
                    reconcile = true;
                    heartbeatAt = heartbeat(emitter, heartbeatAt);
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

    private Duration waitDuration(long heartbeatAt) {
        Duration untilHeartbeat = Duration.ofNanos(Math.max(1,
                heartbeatAt - System.nanoTime()));
        return untilHeartbeat.compareTo(reconciliationInterval) < 0
                ? untilHeartbeat : reconciliationInterval;
    }

    private long heartbeat(SseEmitter emitter, long heartbeatAt)
            throws IOException {
        long now = System.nanoTime();
        if (now >= heartbeatAt) {
            emitter.send(SseEmitter.event().comment("keepalive"));
            heartbeatAt = now + heartbeatInterval.toNanos();
        }
        return heartbeatAt;
    }

    private static AtomicBoolean callbacks(SseEmitter emitter) {
        AtomicBoolean closed = new AtomicBoolean();
        emitter.onCompletion(() -> closed.set(true));
        emitter.onTimeout(() -> closed.set(true));
        emitter.onError(error -> closed.set(true));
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
        private final SessionPrincipal principal;
        private final String rawActorId;
        private final SessionRecord session;
        // MIN_VALUE, not 0: nanoTime may be negative, and a first check must
        // always run.
        private long recheckAt = Long.MIN_VALUE;

        private ReadGrant(SseEmitter emitter, AtomicBoolean closed,
                SessionPrincipal principal, String rawActorId,
                SessionRecord session) {
            this.emitter = emitter;
            this.closed = closed;
            this.principal = principal;
            this.rawActorId = rawActorId;
            this.session = session;
        }

        private boolean stillReadable() {
            long now = System.nanoTime();
            if (now < recheckAt) {
                return true;
            }
            if (ManagedEventStreamService.this.stillReadable(emitter, closed,
                    principal, rawActorId, session)) {
                recheckAt = now + readGrantRecheckInterval.toNanos();
                return true;
            }
            return false;
        }
    }

    private boolean stillReadable(SseEmitter emitter, AtomicBoolean closed,
            SessionPrincipal principal, String rawActorId, SessionRecord session) {
        try {
            if (principal == null) {
                agentService.requireReadGrant(session, rawActorId);
            } else {
                agentService.requireReadGrant(session, principal);
            }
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
