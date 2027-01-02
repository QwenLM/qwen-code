package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestReceipt;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.LeasedTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Records the event envelopes a Hosted Harness pushes for a Turn whose
 * dispatch lease it holds, by the same rules as the dispatcher's stream
 * consumer. Each request renews that lease.
 */
@Component
public class HarnessEventIngest {
    static final String OWNER_PREFIX = AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX;
    static final String BLOCKED_MESSAGE = "The Hosted Harness stopped with recovery blocked;"
            + " reconcile its saved execution before continuing.";
    private static final Logger LOG = LoggerFactory.getLogger(HarnessEventIngest.class);
    private static final Set<String> ACTIVE = Set.of("ACCEPTED", "RUNNING", "CANCELLING");

    private final AgentStateStore store;
    private final ManagedSessionStore sessionStore;
    private final HarnessEventProjector projector;
    private final HarnessConnector harness;
    private final Duration leaseDuration;
    private final Duration renewInterval;
    private final int batchMaxEvents;
    private final int batchMaxBytes;

    public HarnessEventIngest(AgentStateStore store, ManagedSessionStore sessionStore,
            HarnessEventProjector projector, HarnessConnector harness, ManagedAgentSettings properties) {
        this.store = store;
        this.sessionStore = sessionStore;
        this.projector = projector;
        this.harness = harness;
        this.leaseDuration = properties.getDispatch().getLeaseDuration();
        this.renewInterval = properties.getDispatch().getLeaseRenewInterval();
        this.batchMaxEvents = properties.getEvents().getBatchMaxEvents();
        this.batchMaxBytes = properties.getEvents().getBatchMaxBytes();
        if (batchMaxEvents <= 0 || batchMaxBytes <= 0) {
            throw new IllegalStateException(
                    "Managed event batch limits must be positive");
        }
    }

    public IngestReceipt ingest(String tenantId, String sessionId, String writerToken,
            IngestEventsRequest request) {
        List<SourceEvent> events = decode(request);
        long committedSequence = sessionStore.authenticateEventIngest(tenantId, sessionId,
                writerToken, request.workspaceId(), request.writerId(), request.writerGeneration(),
                ManagedSessionStoreModels.INGEST_END_PARKED.equals(request.end())
                        || ManagedSessionStoreModels.INGEST_END_HANDED_OVER.equals(request.end()));
        String owner = OWNER_PREFIX + request.writerId();
        TurnRecord turn = requireOwned(tenantId, sessionId, request, owner);
        // Adoption in requireOwned takes the push's afterSequence as the lost 202's watermark. That holds only
        // while requireOwned runs before this check and no reply before an admission carries a cursor.
        long cursor = cursor(turn);
        long deltaCursor = turn.harnessLastDeltaId();
        if (request.afterSequence() > cursor) {
            throw refusalWithDetails(ManagedSessionStoreModels.ERROR_INGEST_CURSOR_MISMATCH,
                    "The batch does not continue the recorded cursor.",
                    Map.of("cursor", cursor, "deltaCursor", deltaCursor));
        }
        boolean recorded = hasUnrecorded(request, events, cursor, deltaCursor);
        if (recorded) {
            try {
                if (record(turn, owner, request, events, cursor, deltaCursor)) {
                    harness.observeTerminal(tenantId, sessionId, request.writerId(), turn.promptId());
                    TurnRecord settled = store.findTurn(tenantId, sessionId, turn.turnId()).orElse(null);
                    long finalCursor = settled == null ? request.throughSequence() : cursor(settled);
                    long finalDeltaCursor = settled == null
                            ? maxAcceptedDelta(events, cursor, deltaCursor)
                            : settled.harnessLastDeltaId();
                    return receipt(finalCursor, finalDeltaCursor, true);
                }
            } catch (IllegalStateException lost) {
                requireOwned(tenantId, sessionId, request, owner);
                throw lost;
            }
            cursor = request.throughSequence();
            deltaCursor = maxAcceptedDelta(events, cursor(turn), deltaCursor);
        }
        if (request.end() != null) {
            end(turn, owner, request, committedSequence);
            return receipt(cursor, deltaCursor, false);
        }
        // Recording the push already renewed the lease.
        if (!recorded && !store.renewTurn(tenantId, sessionId, turn.turnId(), owner, leaseDuration)) {
            throw refusal(ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER,
                    "The Harness no longer holds the Turn.", null);
        }
        return receipt(cursor, deltaCursor, false);
    }

    private static boolean hasUnrecorded(IngestEventsRequest request,
            List<SourceEvent> events, long cursor, long deltaCursor) {
        if (request.throughSequence() > cursor) {
            return true;
        }
        for (SourceEvent event : events) {
            if (event.ephemeralDelta() && event.id() >= cursor
                    && event.deltaSeq() > deltaCursor) {
                return true;
            }
        }
        return false;
    }

    private static long maxAcceptedDelta(List<SourceEvent> events, long cursor,
            long deltaCursor) {
        long max = deltaCursor;
        for (SourceEvent event : events) {
            if (event.ephemeralDelta() && event.id() >= cursor
                    && event.deltaSeq() > max) {
                max = event.deltaSeq();
            }
        }
        return max;
    }

    private boolean record(TurnRecord turn, String owner, IngestEventsRequest request,
            List<SourceEvent> events, long cursor, long deltaCursor) {
        HarnessEventRecorder recorder = new HarnessEventRecorder(store, projector, turn, owner,
                request.writerId(), request.eventEpoch(), batchMaxEvents, batchMaxBytes);
        for (SourceEvent event : events) {
            boolean fresh = event.ephemeralDelta()
                    ? event.id() >= cursor && event.deltaSeq() > deltaCursor
                    : event.id() > cursor;
            if (fresh && recorder.accept(event)) {
                return true;
            }
        }
        // Envelopes the Turn filtered out still move its cursor to the end
        // of the batch, so an end marker can prove the journal was drained.
        recorder.advanceThrough(request.throughSequence());
        recorder.flush();
        return false;
    }

    private void end(TurnRecord turn, String owner, IngestEventsRequest request,
            long committedSequence) {
        if (request.throughSequence() != committedSequence) {
            throw refusalWithDetails(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED,
                    "The end marker does not follow the committed journal.",
                    Map.of("reason", "journal_behind", "committedSequence", committedSequence));
        }
        if (ManagedSessionStoreModels.INGEST_END_HANDED_OVER.equals(request.end())) {
            // The Turn goes on in another Harness: without a lease the next scan dispatches it.
            store.handOverTurn(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                    request.writerId());
            return;
        }
        boolean ended = ManagedSessionStoreModels.INGEST_END_PARKED.equals(request.end())
                ? store.parkTurnForAction(turn.tenantId(), turn.sessionId(), turn.turnId(), owner)
                : store.markTurnRecoveryBlocked(turn.tenantId(), turn.sessionId(), turn.turnId(),
                        owner, AgentStateStore.HARNESS_RECOVERY_BLOCKED, BLOCKED_MESSAGE);
        if (!ended) {
            TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId())
                    .orElse(turn);
            boolean parked = ManagedSessionStoreModels.INGEST_END_PARKED.equals(request.end());
            if (parked && "RUNNING".equals(current.status())) {
                // The answer came while the Harness parked. Its writer is sealed, so only a new
                // dispatch can continue the Turn; keeping the lease would delay that until it lapses.
                store.handOverTurn(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                        request.writerId());
                return;
            }
            boolean stateSupportsMarker = !parked && ACTIVE.contains(current.status())
                    && !"CANCELLING".equals(current.status());
            if (stateSupportsMarker) {
                throw refusalWithDetails(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED,
                        "The Turn no longer accepts the end marker.",
                        Map.of("reason", "end_marker_not_applicable"));
            }
            throw refusalWithDetails(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED,
                    "The Turn's durable state does not support the end marker.",
                    Map.of("reason", "turn_state_unsupported", "turnStatus", current.status()));
        }
    }

    private TurnRecord requireOwned(String tenantId, String sessionId,
            IngestEventsRequest request, String owner) {
        LeasedTurn leased = store.findLeasedTurn(tenantId, sessionId, request.turnId()).orElse(null);
        TurnRecord turn = leased == null ? null : leased.turn();
        if (turn == null || !request.promptId().equals(turn.promptId())
                || !ACTIVE.contains(turn.status())) {
            throw refusal(ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER,
                    "The Turn is not active for this prompt.", null);
        }
        if (!request.eventEpoch().equals(turn.harnessEventEpoch())) {
            // An end marker may come from a sealed writer, so only a plain push stands in for a lost 202.
            if (turn.harnessEventEpoch() != null || request.end() != null
                    || !store.adoptIngestAdmission(tenantId, sessionId, turn.turnId(), request.promptId(),
                            request.writerId(), request.eventEpoch(), request.afterSequence(), leaseDuration)) {
                throw refusal(ManagedSessionStoreModels.ERROR_INGEST_NOT_READY,
                        "The Turn's admission at this event epoch is not recorded.", null);
            }
            LOG.info("Managed Harness event ingest adopted a Turn admission whose reply was lost tenant={}"
                    + " session={} turn={} writer={}", tenantId, sessionId, turn.turnId(), request.writerId());
            leased = store.findLeasedTurn(tenantId, sessionId, request.turnId()).orElseThrow();
            turn = leased.turn();
        }
        if (!owner.equals(turn.dispatchOwner()) || !leased.leaseLive()) {
            throw refusal(ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER,
                    "The Harness no longer holds the Turn.", null);
        }
        return turn;
    }

    private IngestReceipt receipt(long cursor, long deltaCursor, boolean terminal) {
        return new IngestReceipt(cursor, deltaCursor, renewInterval.toMillis(), terminal);
    }

    private static long cursor(TurnRecord turn) {
        return turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
    }

    // Hosted Harness event envelope rules matching the SDK decoder so the
    // projector receives canonical values.
    private static List<SourceEvent> decode(IngestEventsRequest request) {
        if (request.throughSequence() < request.afterSequence()) {
            throw invalid("throughSequence must not precede afterSequence.");
        }
        List<SourceEvent> events = new ArrayList<>(request.events().size());
        long previous = request.afterSequence();
        long previousDelta = 0L;
        for (Map<String, Object> envelope : request.events()) {
            if (envelope == null || !Integer.valueOf(1).equals(envelope.get("v"))) {
                throw invalid("Each event must be a version 1 envelope.");
            }
            if (!(envelope.get("type") instanceof String type) || type.isEmpty()) {
                throw invalid("Each event must name its type.");
            }
            if (!(envelope.get("id") instanceof Integer || envelope.get("id") instanceof Long)) {
                throw invalid("Each event must carry its journal sequence.");
            }
            long id = ((Number) envelope.get("id")).longValue();
            if (!envelope.containsKey("data")) {
                throw invalid("Each event must carry data.");
            }
            Object promptId = envelope.get("promptId");
            Object metadata = envelope.get("_meta");
            if (promptId != null && !(promptId instanceof String)
                    || metadata != null && !(metadata instanceof Map<?, ?>)) {
                throw invalid("An event promptId must be a string and its _meta an object.");
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> meta = metadata == null ? Map.of() : (Map<String, Object>) metadata;
            Object rawDeltaSeq = envelope.get("deltaSeq");
            if (rawDeltaSeq != null) {
                if (!(rawDeltaSeq instanceof Integer || rawDeltaSeq instanceof Long)) {
                    throw invalid("Ephemeral deltaSeq must be a positive integer.");
                }
                long deltaSeq = ((Number) rawDeltaSeq).longValue();
                if (deltaSeq <= previousDelta
                        || deltaSeq > ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
                    throw invalid("Ephemeral deltaSeq must increase within the batch.");
                }
                if (!(envelope.get("messageId") instanceof String messageId)
                        || messageId.isEmpty() || messageId.length() > 128
                        || messageId.endsWith(" ") || messageId.indexOf(':') >= 0) {
                    throw invalid("Ephemeral delta must carry a valid messageId.");
                }
                if (!"session_update".equals(type)
                        || !request.promptId().equals(promptId)) {
                    throw invalid("Ephemeral delta must be a session_update for the Turn promptId.");
                }
                if (id != previous || id > request.throughSequence()) {
                    throw invalid("Ephemeral delta id must anchor to the preceding journal sequence.");
                }
                previousDelta = deltaSeq;
                events.add(new SourceEvent(id, deltaSeq, messageId, type,
                        envelope.get("data"), (String) promptId, meta));
            } else {
                if (envelope.containsKey("messageId")) {
                    throw invalid("Only ephemeral delta envelopes may carry top-level messageId.");
                }
                if ("message_retracted".equals(type)
                        && envelope.get("data") instanceof Map<?, ?> retractionData
                        && retractionData.containsKey("messageId")
                        && retractionData.get("messageId") != null) {
                    if (!(retractionData.get("messageId") instanceof String retractionMsgId)
                            || retractionMsgId.isEmpty() || retractionMsgId.length() > 128
                            || retractionMsgId.endsWith(" ")
                            || retractionMsgId.indexOf(':') >= 0) {
                        throw invalid("Retraction messageId must be a valid non-colon identifier.");
                    }
                }
                if (id <= previous || id > request.throughSequence()) {
                    throw invalid("Event sequences must increase within the batch range.");
                }
                previous = id;
                events.add(new SourceEvent(id, type, envelope.get("data"), (String) promptId, meta));
            }
        }
        return events;
    }

    private static ManagedAgentException invalid(String message) {
        return new ManagedAgentException(400, ManagedSessionStoreModels.ERROR_INVALID_REQUEST, message);
    }

    private static ManagedAgentException refusal(String code, String message, Long cursor) {
        return cursor == null ? new ManagedAgentException(409, code, message)
                : new ManagedAgentException(409, code, message, Map.of("cursor", cursor));
    }

    private static ManagedAgentException refusalWithDetails(String code, String message,
            Map<String, Object> details) {
        return new ManagedAgentException(409, code, message, details);
    }
}
