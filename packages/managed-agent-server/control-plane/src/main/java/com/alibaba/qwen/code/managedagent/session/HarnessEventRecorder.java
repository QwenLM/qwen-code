package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AssistantTextReconciliation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Records one Turn's Hosted Harness source events, whether they arrive on
 * the Harness event stream or in ingest requests: filtering, retraction,
 * projection and batching are the same for both.
 */
final class HarnessEventRecorder {
    private final AgentStateStore store;
    private final HarnessEventProjector projector;
    private final TurnRecord turn;
    private final String owner;
    private final String bootId;
    private final String eventEpoch;
    private final int batchMaxEvents;
    private final int batchMaxBytes;
    // For a stream, whose later text is still to come. A push already holds its whole batch.
    private final boolean firstTextAtOnce;
    private final Runnable beforeWrite;
    private final List<HarnessEvent> batch = new ArrayList<>();
    private int batchBytes;
    private long acceptedThrough;
    private boolean flushFirstVisibleText;

    HarnessEventRecorder(AgentStateStore store, HarnessEventProjector projector,
            TurnRecord turn, String owner, String bootId, String eventEpoch,
            int batchMaxEvents, int batchMaxBytes, boolean firstTextAtOnce, Runnable beforeWrite) {
        this.store = store;
        this.projector = projector;
        this.turn = turn;
        this.owner = owner;
        this.bootId = bootId;
        this.eventEpoch = eventEpoch;
        this.batchMaxEvents = batchMaxEvents;
        this.batchMaxBytes = batchMaxBytes;
        this.firstTextAtOnce = firstTextAtOnce;
        this.flushFirstVisibleText = firstTextAtOnce;
        this.beforeWrite = beforeWrite;
    }

    /** Accepts the next source event; true once the Turn's terminal event is recorded. */
    boolean accept(SourceEvent source) {
        if (source.id() == null
                || source.promptId() != null
                && !turn.promptId().equals(source.promptId())) {
            return false;
        }
        acceptedThrough = source.id();
        if ("message_retracted".equals(source.type())) {
            // A restarted model attempt retracts the prefix the failed
            // one published (#13319). Flush the pending batch first:
            // the retraction range covers deltas this stream already
            // read but has not recorded yet.
            flush();
            Map<?, ?> retraction = source.data() instanceof Map<?, ?> data ? data : Map.of();
            Object rawMessageId = retraction.get("messageId");
            String messageId = null;
            if (rawMessageId != null) {
                if (!(rawMessageId instanceof String id) || id.isEmpty() || id.length() > 128
                        || id.endsWith(" ") || id.indexOf(':') >= 0) {
                    throw new IllegalStateException("Invalid Hosted retraction messageId");
                }
                messageId = id;
            }
            if (retraction.containsKey("throughSequence")) {
                Object through = retraction.get("throughSequence");
                Object sourceBoot = retraction.get("sourceBootId");
                Object sourceEpoch = retraction.get("sourceEventEpoch");
                if (!(through instanceof Number) || !(sourceBoot instanceof String) || !(sourceEpoch instanceof String)) {
                    throw new IllegalStateException("Invalid bounded Hosted retraction source");
                }
                store.retractHarnessTurnOutput(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                        eventEpoch, retractionFromSequence(source), source.id(),
                        (String) sourceBoot, (String) sourceEpoch,
                        ((Number) through).longValue(), messageId);
            } else {
                store.retractHarnessTurnOutput(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                        eventEpoch, retractionFromSequence(source), source.id(),
                        null, null, null, messageId);
            }

            // The replay's first chunk is the new first visible text:
            // the transcript it replaces was just blanked.
            flushFirstVisibleText = firstTextAtOnce;
            return false;
        }
        ProjectedEvent projection = projector.project(source, turn.turnId());
        HarnessEvent event = source.ephemeralDelta()
                ? new HarnessEvent(source.id(), source.deltaSeq(),
                        bootId + ":" + eventEpoch + ":d:" + source.messageId()
                                + ":" + source.deltaSeq() + ":" + source.id(),
                        projection)
                : new HarnessEvent(source.id(),
                        bootId + ":" + eventEpoch + ":" + source.id(),
                        projection, parseTextReconciliation(source));
        if (firstTextAtOnce && projection != null && !isTextDelta(projection)) {
            flush();
            record(List.of(event));
            return projection.terminal();
        }
        int size = estimatedBytes(projection);
        if (!firstTextAtOnce && !batch.isEmpty() && batchBytes + size > batchMaxBytes) {
            flush();
        }
        batch.add(event);
        batchBytes += size;
        if (projection != null && projection.terminal()) {
            flush();
            return true;
        }
        if (projection != null && flushFirstVisibleText) {
            flush();
            flushFirstVisibleText = false;
        } else if (batch.size() >= batchMaxEvents
                || batchBytes >= batchMaxBytes) {
            flush();
        }
        return false;
    }

    /** Advances the Turn cursor past filtered trailing envelopes in the same batch. */
    void advanceThrough(long throughSequence) {
        if (acceptedThrough >= throughSequence) {
            return;
        }
        acceptedThrough = throughSequence;
        batch.add(new HarnessEvent(throughSequence,
                bootId + ":" + eventEpoch + ":" + throughSequence, null));
        batchBytes += estimatedBytes(null);
        if (batch.size() >= batchMaxEvents || batchBytes >= batchMaxBytes) {
            flush();
        }
    }

    void flush() {
        if (!batch.isEmpty()) {
            record(List.copyOf(batch));
            batch.clear();
        }
        batchBytes = 0;
    }

    boolean isEmpty() {
        return batch.isEmpty();
    }

    private void record(List<HarnessEvent> events) {
        beforeWrite.run();
        store.recordHarnessEvents(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, eventEpoch, events);
    }

    private static AssistantTextReconciliation parseTextReconciliation(
            SourceEvent source) {
        if (source.metadata() == null
                || !(source.metadata().get("reconcileAssistantText") instanceof Map<?, ?> raw)) {
            return null;
        }
        Object messageId = raw.get("messageId");
        Object text = raw.get("text");
        if (!(messageId instanceof String id) || id.isEmpty() || id.length() > 128
                || id.endsWith(" ") || id.indexOf(':') >= 0
                || !(text instanceof String body) || body.isEmpty()) {
            return null;
        }
        return new AssistantTextReconciliation(id, body);
    }

    private static boolean isTextDelta(ProjectedEvent event) {
        return "item.output_text.delta".equals(event.type())
                || "item.reasoning.delta".equals(event.type());
    }

    // The journal sequence of the retracted message's first delta (#13319).
    // Fail closed on a malformed event: skipping it would keep the orphaned
    // prefix in the public transcript.
    private static long retractionFromSequence(SourceEvent event) {
        Object data = event.data();
        if (data instanceof Map<?, ?> map) {
            Object fromSequence = map.get("fromSequence");
            if (fromSequence instanceof Number number) {
                return number.longValue();
            }
        }
        throw new IllegalStateException(
                "Hosted Harness retraction is missing fromSequence");
    }

    private static int estimatedBytes(ProjectedEvent event) {
        if (event == null) {
            return 64;
        }
        Object text = event.data().get("text");
        return 128 + (text instanceof String
                ? ((String) text).getBytes(StandardCharsets.UTF_8).length
                : event.data().toString().getBytes(StandardCharsets.UTF_8)
                        .length);
    }
}
