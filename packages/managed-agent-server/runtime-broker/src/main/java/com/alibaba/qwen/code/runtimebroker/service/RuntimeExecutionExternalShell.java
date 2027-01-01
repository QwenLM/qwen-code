package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.invalid;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isDetachedCapture;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isPublicationV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

/**
 * The external foreground-Shell capture lane, split out of the execution
 * dispatcher along the producer seam: opening and renewing the worker's own
 * channel, and moving its captured bytes into the original publication before
 * the execution settles. The dispatcher keeps the claim, the invoke and the
 * settle; only this lane's bytes and their proof live here.
 */
final class RuntimeExecutionExternalShell {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeExecutionExternalShell.class);
    private final RuntimePublicationVerifier publicationVerifier;
    private final ToolExecutionRepository executionRepository;
    // The external channel's horizon renewal is a guarded repository read plus
    // an attested HTTP exchange; it must not run on the tick thread that renews
    // every other claim. Virtual threads need no shutdown of their own.
    private final Thread.Builder.OfVirtual channelRenewals =
            Thread.ofVirtual().name("external-shell-renew-", 0);
    private final RuntimeProvisionTracing tracing;
    // The Shells this Broker waits for. They run on when it closes.
    private final Set<ToolExecutionRecord> running = ConcurrentHashMap.newKeySet();

    RuntimeExecutionExternalShell(RuntimePublicationVerifier publicationVerifier,
            ToolExecutionRepository executionRepository,
            RuntimeProvisionTracing tracing) {
        this.publicationVerifier = publicationVerifier;
        this.executionRepository = executionRepository;
        this.tracing = tracing;
    }

    private static boolean ownsDispatch(ToolExecutionRecord current,
            ToolExecutionRecord claimed) {
        return claimed.getDispatchGeneration() == current.getDispatchGeneration()
                && Objects.equals(claimed.getDispatchOwner(), current.getDispatchOwner());
    }

    static boolean unusedChannel(ToolExecutionRecord current) {
        return current == null || (current.getState() != ToolExecutionRecord.State.UNKNOWN
                && current.getDispatchOwner() == null
                && (current.isTerminal() || current.isCancelRequested()));
    }

    /**
     * The external foreground-Shell lane, whose worker publishes nothing to the
     * control plane: the Broker moves its bytes itself. Every other v3
     * placement has its worker finish its own publication before it settles, so
     * only the durable envelope may answer there; this lane's worker settles on
     * its local capture, and the move below is what makes that result durable.
     */
    static boolean lane(SessionContext context,
            ToolExecutionRecord execution) {
        return WorkspaceExecutionProfile.usesExternalBrokerPull(context.binding().getRequest())
                && isPublicationV3(execution.getReference());
    }

    /** Whether the placement takes this Tool v3 payload. The payload admission has asked what the worker declared. */
    static boolean runs(RuntimeProvisionRequest request, Map<String, Object> payload) {
        if (ManagedHoldFamily.startedBy(payload) != null) {
            return WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(request);
        }
        return payload != null && "run_shell_command".equals(payload.get("toolName"))
                && payload.get("input") instanceof Map<?, ?> input
                && !Boolean.TRUE.equals(input.get("is_monitor"));
    }

    void entered(SessionContext context, ToolExecutionRecord executing) {
        if (lane(context, executing)) {
            running.add(executing);
        }
    }

    void left(ToolExecutionRecord executing) {
        running.remove(executing);
    }

    /** Ends the claims of the running Shells within a second, so the next Broker need not wait for them. */
    void releaseClaims() {
        try {
            running.forEach(executing -> executionRepository.renewDispatch(
                    executing.getExecutionCallId(), executing.getDispatchOwner(),
                    executing.getDispatchGeneration(), Duration.ofMillis(1)));
        } catch (RuntimeException ignored) {
            // An unreachable database must not hold up shutdown once per claim; the rest lapse.
        }
    }

    /**
     * Re-opens the external worker's channel for a dispatch this process did
     * not start. {@code begin} is idempotent per execution, so the recovery arm
     * gets the channel the original dispatch opened.
     *
     * <p>Every other placement, and a cancel-requested record — which carries
     * no grant and can only settle as not-started — needs no channel at all.
     */
    CompletionStage<String> channel(SessionContext context,
            ToolExecutionRecord executing, RuntimePublicationGrant grant) {
        // A deferred file Tool on the Shell placement has no channel: it
        // publishes nothing, so `lane` is false and there is nothing to open.
        if (!lane(context, executing) || executing.isCancelRequested()) {
            return CompletableFuture.completedFuture(null);
        }
        var producer = publicationVerifier == null ? null : publicationVerifier.externalShell();
        if (producer == null || grant == null) {
            return CompletableFuture.failedFuture(invalid("runtime_payload_invalid",
                    "External Shell requires its original publication grant"));
        }
        return safeStage(() -> producer.begin(context.lease(), context.binding(), executing, grant));
    }

    CompletionStage<Void> discard(SessionContext context, ToolExecutionRecord executing,
            RuntimePublicationGrant grant) {
        return discard(publicationVerifier, context, executing, grant);
    }

    static CompletionStage<Void> discardUnused(RuntimePublicationVerifier verifier,
            ToolExecutionRepository executionRepository, SessionContext context,
            ToolExecutionRecord execution, RuntimePublicationGrant grant) {
        ToolExecutionRecord current = executionRepository.findByExecutionCallId(
                execution.getExecutionCallId());
        return unusedChannel(current)
                ? discard(verifier, context, execution, grant)
                : CompletableFuture.completedFuture(null);
    }

    private static CompletionStage<Void> discard(RuntimePublicationVerifier verifier,
            SessionContext context, ToolExecutionRecord executing,
            RuntimePublicationGrant grant) {
        if (!lane(context, executing)) {
            return CompletableFuture.completedFuture(null);
        }
        var producer = verifier == null ? null : verifier.externalShell();
        if (producer == null) {
            return CompletableFuture.completedFuture(null);
        }
        return safeStage(() -> producer.discard(context.lease(), context.binding(), executing, grant))
                .whenComplete((ignored, error) -> logDiscardFailure(executing, error));
    }

    static CompletionStage<ToolExecutionRecord> discardRecord(ExternalShellPublication shell,
            SessionContext context, ToolExecutionRecord record, ToolExecutionRecord result,
            RuntimePublicationGrant grant) {
        return safeStage(() -> shell.discard(context.lease(), context.binding(), record, grant))
                .whenComplete((ignored, error) -> logDiscardFailure(record, error))
                .handle((ignored, error) -> {
                    if (RuntimeBrokerSupport.unwrap(error) instanceof Error fatal) {
                        throw new CompletionException(fatal);
                    }
                    return result;
                });
    }

    static void logDiscardFailure(ToolExecutionRecord execution, Throwable error) {
        if (error != null) {
            LOG.warn("Failed to discard unused external Shell channel for {}",
                    execution.getExecutionCallId(), error);
        }
    }

    CompletionStage<Void> discardSkippedAfterSettle(SessionContext context,
            ToolExecutionRecord executing, RuntimePublicationGrant grant,
            boolean skipped, boolean settled, boolean channelOpened) {
        if (!skipped || !channelOpened) {
            return CompletableFuture.completedFuture(null);
        }
        if (!settled && !terminalOwnedBy(executing)) {
            return CompletableFuture.completedFuture(null);
        }
        return discard(context, executing, grant);
    }

    private boolean terminalOwnedBy(ToolExecutionRecord executing) {
        ToolExecutionRecord current = executionRepository.findByExecutionCallId(
                executing.getExecutionCallId());
        return current != null && current.isTerminal()
                && ownsDispatch(current, executing)
                && current.sameIdentity(executing)
                && current.sameAuthorization(executing);
    }

    CompletionStage<Void> discardUnstartedAfterCancel(RuntimeExecutionState executionState,
            SessionContext context, ToolExecutionRecord claimed, ToolExecutionRecord executing,
            RuntimePublicationGrant grant) {
        if (executing == null || !executing.isTerminal()
                || !ownsDispatch(executing, claimed)) {
            return CompletableFuture.completedFuture(null);
        }
        executionState.settleUnstartedBackgroundSiblings(executing.getExecutionCallId(),
                executing.getResult());
        return discard(context, executing, grant);
    }

    CompletionStage<Void> dispatchOrDiscard(ToolExecutionRecord claimed,
            SessionContext context, ToolExecutionRecord prepared,
            RuntimePublicationGrant grant, Supplier<CompletionStage<Void>> dispatch) {
        if (claimed == null || claimed.getState() != ToolExecutionRecord.State.DISPATCHING) {
            return discardUnused(publicationVerifier, executionRepository, context,
                    claimed == null ? prepared : claimed, grant);
        }
        return dispatch.get();
    }

    CompletionStage<Void> discardUnusedAfterWait(SessionContext context,
            ToolExecutionRecord prepared, RuntimePublicationGrant grant, String externalChannelId) {
        if (externalChannelId == null) {
            return CompletableFuture.completedFuture(null);
        }
        return discardUnused(publicationVerifier, executionRepository, context, prepared, grant);
    }

    /**
     * Moves the external worker's capture into the original publication before
     * the execution settles: the producer lane requires a live, non-draining
     * binding and an unsettled execution, so a later attempt could never
     * publish these bytes. A refusal or a lost answer marks the execution
     * UNKNOWN and leaves the worker channel unacknowledged, which keeps the
     * close refusing instead of releasing storage whose bytes never arrived.
     */
    CompletionStage<Map<String, Object>> move(SessionContext context,
            ToolExecutionRecord executing, RuntimePublicationGrant grant,
            String externalChannelId, Map<String, Object> result) {
        // Only the publication-v3 Shell result has bytes to move; a deferred
        // file Tool settles on the worker's own answer.
        if (!lane(context, executing)) {
            return CompletableFuture.completedFuture(result);
        }
        var producer = publicationVerifier == null ? null : publicationVerifier.externalShell();
        boolean started = !"not_started".equals(result.get("executionStatus"));
        boolean captured = started
                && result.get("capture") instanceof Map<?, ?> capture
                && "complete".equals(capture.get("captureStatus"));
        if (!started || isDetachedCapture(result)) {
            // The process never ran, so no channel holds bytes. This is the one
            // started-less outcome the Harness can record as not-started. Work
            // that outlives its call has no channel either: its output is pulled.
            return CompletableFuture.completedFuture(result);
        }
        if (!captured) {
            // A started call with an incomplete capture cannot be published:
            // `finish` admits only a complete capture, so no retry ever moves
            // these bytes. Settling it would be worse than a refusal — the
            // worker's own drain proof would still report `capture_incomplete`
            // forever, while the settled row would let the close reach the stop
            // and then wedge with no exit. Keep the record recoverable instead.
            return CompletableFuture.failedFuture(conflict("workspace_close_identity_unverified",
                    "External Shell capture did not complete"));
        }
        Map<String, Object> alreadyPublished = publicationVerifier == null
                ? null : publicationVerifier.finished(executing);
        if (alreadyPublished != null) {
            // A recovered dispatch whose drain already finished but whose settle
            // did not land. Re-running the move would publish over a FINISHED
            // lane and refuse; the durable envelope is already the outcome.
            return CompletableFuture.completedFuture(alreadyPublished);
        }
        if (producer == null || grant == null || externalChannelId == null) {
            // A complete capture with no lane to move it must not settle: its
            // bytes would be unreachable and the close could never be proven.
            return CompletableFuture.failedFuture(conflict("workspace_close_identity_unverified",
                    "External Shell capture has no original publication channel"));
        }
        ToolExecutionRecord current = executionRepository.findByExecutionCallId(
                executing.getExecutionCallId());
        if (current == null || !ownsDispatch(current, executing)) {
            return CompletableFuture.completedFuture(null);
        }
        return safeStage(() -> producer.drain(context.lease(), context.binding(), current,
                grant, externalChannelId, result))
                .thenApply(ignored -> {
                    // The drain rebuilt the manifest over the bytes it moved and
                    // finished the publication with it, so that envelope — not
                    // the worker's, which names its own local manifest — is the
                    // result this execution owns. The Harness compares the
                    // settled result against `/finished` verbatim, and a later
                    // reconcile answers from the same durable envelope.
                    Map<String, Object> published = publicationVerifier.finished(current);
                    if (published == null) {
                        throw conflict("workspace_close_identity_unverified",
                                "External Shell drain did not finish its publication");
                    }
                    return published;
                });
    }

    /**
     * The worker channel is bounded by the publication grant, whose horizon
     * is the writer lease the Harness keeps renewing. A foreground Shell may
     * outlive one lease, so each dispatch renewal pushes the grant's current
     * horizon there too; without it the capture would close mid-command and
     * the drain could never finish. A refusal is not claim loss: the drain
     * itself re-reads the channel and refuses honestly if it really closed.
     */
    void renewChannel(SessionContext context, ToolExecutionRecord original,
            RuntimePublicationGrant grant, CompletionStage<String> externalChannel,
            AtomicBoolean closed) {
        if (closed.get() || grant == null || publicationVerifier == null
                || !WorkspaceExecutionProfile.usesExternalBrokerPull(
                        context.binding().getRequest())) {
            return;
        }
        var producer = publicationVerifier.externalShell();
        if (producer == null) {
            return;
        }
        var pending = externalChannel.toCompletableFuture();
        String channelId = pending.isCompletedExceptionally() ? null : pending.getNow(null);
        if (channelId == null) {
            return;
        }
        // The grant recheck takes the publication row's FOR UPDATE and the
        // renewal itself is an attested HTTP exchange. The tick thread also
        // renews every other claim, so neither may run on it: hand the pair
        // to a virtual thread and let the next tick start on time.
        channelRenewals.start(tracing.tracer().wrap(() -> {
            try {
                var current = publicationVerifier.verify(original,
                        grant.publicationId(), grant.token());
                producer.renew(context.lease(), context.binding(), current, channelId)
                        .toCompletableFuture().join();
            } catch (RuntimeException unavailable) {
                // The grant is fenced or the channel is gone. The drain
                // observes the same refusal, so this must not settle or
                // abandon anything here.
            }
        }));
    }
}
