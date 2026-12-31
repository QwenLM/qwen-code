package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorktreeOperations;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.PendingChild;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.RelayRow;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.session.LeaseRenewalRunner;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.function.Supplier;

/**
 * H4b: the first cross-Session dispatcher — the child result relay. It
 * discovers child_agent and workflow runs whose delivery line still
 * needs work, drives their idempotent creation, commits the
 * control-plane revisions (dispatch, attach, result, acceptance, the
 * delivered step), and classifies what cannot be proven: a result
 * reaching a closing or closed parent is `orphaned` — recorded, never
 * fed to a model; a fact that stays unproven past its bounded retries
 * is `unknown` — visible, never re-executed. Every step reconciles
 * from what is committed (the parent's record chain, the child
 * Session's rows) and never from its own memory, so a restart of this
 * worker, of the Java instance or of a claim re-runs the same verbs
 * idempotently.
 */
@Service
public class ChildResultRelay {
    private static final Logger LOG = LoggerFactory
            .getLogger(ChildResultRelay.class);
    private static final int SCAN_LIMIT = 50;
    // The copy bound is the parent's durable inline bound, never wider: a
    // result the resource store cannot inline gets the quota_exceeded /
    // byte_limit refusal with its proven classification, instead of a
    // deterministic 409 on every retry until the row gives up unknown.
    private static final int MAX_RESULT_BYTES =
            ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES;
    /** Bounded retries before a fact is declared unknown, never guessed. */
    private static final int MAX_ATTEMPTS = 64;
    /** A claim's life between renewals; a running step renews it every third of it. */
    private static final long LEASE_MS = 30_000;
    /** The watch gap for a Turn that keeps running — a wait, not a failure. */
    private static final long HEARTBEAT_MS = 5_000;
    // A close debt on a host without close capability cannot be
    // discharged until the capability returns, which takes a restart:
    // look again rarely instead of on every heartbeat.
    private static final long CLOSE_DEBT_IDLE_MS = 300_000;
    // H4d-b: a continuation's first input carries its chain's history,
    // measured as the JSON text the Hosted prompt bound reads, below that
    // 64 KiB bound with room for the record around it.
    private static final int CONTINUATION_INPUT_BYTES = 48 * 1024;
    private static final int CONTINUATION_CHAIN_LIMIT = 64;
    /** How long a delivered message may wait for the turn that reads it
     * without any activity in the child before it stops holding the
     * child's settlement (a blocked child would hold it forever). */
    private static final long MESSAGE_TURN_WAIT_MS = 30 * 60_000;
    private static final Set<String> TERMINAL_TURNS =
            Set.of("COMPLETED", "FAILED", "CANCELLED");

    private final ChildResultRelayStore relayStore;
    private final ManagedAgentService sessions;
    private final RuntimeBrokerOperations broker;
    private final HarnessConnector harness;
    private final ObjectMapper mapper;
    private final ChildLifecycleAdmissions childCloses;
    private final ChildWorkspaceService childWorkspaces;
    private final ThreadPoolExecutor executor;
    private final Supplier<Long> clock;
    private final long renewMillis;
    private final String owner = "child-relay-" + UUID.randomUUID();
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner(owner, "child-relay-renewal");
    private volatile ManagedAgentSettings settings;

    @Autowired(required = false)
    public void configureSettings(ManagedAgentSettings settings) {
        this.settings = settings;
    }

    @Autowired
    public ChildResultRelay(ChildResultRelayStore relayStore,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> broker,
            HarnessConnector harness, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            ChildLifecycleAdmissions childCloses,
            ChildWorkspaceService childWorkspaces,
            @Qualifier("childRelayExecutor") ThreadPoolTaskExecutor pool) {
        this(relayStore, sessions, broker, harness, mapper, childCloses,
                childWorkspaces, pool.getThreadPoolExecutor(),
                System::currentTimeMillis, LEASE_MS / 3);
    }

    ChildResultRelay(ChildResultRelayStore relayStore,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> broker,
            HarnessConnector harness, ObjectMapper mapper,
            ChildLifecycleAdmissions childCloses,
            ChildWorkspaceService childWorkspaces,
            ThreadPoolExecutor executor, Supplier<Long> clock,
            long renewMillis) {
        this.relayStore = relayStore;
        this.sessions = sessions;
        this.broker = broker.getIfAvailable();
        this.harness = harness;
        this.mapper = mapper;
        this.childCloses = childCloses;
        this.childWorkspaces = childWorkspaces;
        this.executor = executor;
        this.clock = clock;
        this.renewMillis = renewMillis;
    }

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    // Its own one-thread scheduler, apart from the default one that ticks
    // every sibling recovery. The scan only hands its page to the pool, one
    // task per parent, and never waits for it: one slow Session then holds
    // its own parent's rows alone. See
    // docs/design/2026-12-23-managed-relay-parallel-processing.md.
    @Scheduled(scheduler = "childRelayScheduler", fixedDelayString =
            "${qwen.managed-agent.child-relay.scan-delay:2s}")
    public void scan() {
        if (broker == null) {
            return;
        }
        ManagedAgentSettings current = settings;
        if (current != null && current.getHarness() != null
                && !current.getHarness().isWorkspaceChildAgentsEnabled()
                && !current.admitsExternalPackageChildAgents()) {
            return;
        }
        // Parents of the last page still wait for a thread: a new page would
        // only pile up behind them.
        if (!executor.getQueue().isEmpty()) {
            return;
        }
        Map<String, List<PendingChild>> parents = new LinkedHashMap<>();
        for (PendingChild pending : relayStore
                .findPendingChildren(owner, SCAN_LIMIT)) {
            parents.computeIfAbsent(pending.tenantId() + '\n'
                    + pending.parentSessionId(), key -> new ArrayList<>())
                    .add(pending);
        }
        // Once per parent: this worker may claim its own live rows again, so
        // the claim alone does not keep a running row from starting twice.
        parents.forEach((parent, page) -> runner.dispatchOnce(executor,
                parent, () -> page.forEach(this::relay)));
    }

    private void relay(PendingChild pending) {
        try {
            work(pending);
        } catch (RuntimeException error) {
            LOG.warn("child result relay failed tenant={} parent={}"
                    + " run={} failure={}", pending.tenantId(),
                    pending.parentSessionId(), pending.childRunId(),
                    error.getMessage(), error);
        }
    }

    private void work(PendingChild pending) {
        long now = clock.get();
        String parentStatus = relayStore.sessionStatus(pending.tenantId(),
                pending.parentSessionId());
        boolean accepted = relayStore.hasAcceptance(pending.tenantId(),
                pending.parentSessionId(), pending.childRunId());
        if (accepted) {
            // An answered acceptance short-circuits arms the relay never
            // owed a step on (creating/binding), and nothing else — the
            // delivering arm's mark_accepted is the relay's own owed step,
            // and a watching row whose accept committed but whose
            // advance to delivering was lost reconciles through the same
            // idempotent walk (replay the result, the acceptance, then the
            // advance) instead of wedging the discovery window closed. A
            // close_debt row's only owed verb is outliving the acceptance,
            // so it walks through too.
            RelayRow existing = relayStore.find(pending.tenantId(),
                    pending.parentSessionId(), pending.childRunId());
            if (existing == null || !"delivering".equals(existing.state())
                    && !"watching".equals(existing.state())
                    && !"close_debt".equals(existing.state())) {
                return;
            }
        }
        RelayRow row = relayStore.claim(pending.tenantId(),
                pending.parentSessionId(), pending.childRunId(),
                ManagedAgentService.childCreationKey(
                        pending.parentSessionId(), pending.childRunId()),
                owner, LEASE_MS, now);
        if (row == null) {
            return;
        }
        // One step can outlast the claim: a Session load alone takes minutes.
        var renewal = runner.startFixedDelay(Duration.ofMillis(LEASE_MS),
                renewMillis, () -> relayStore.renew(row, owner, LEASE_MS),
                error -> LOG.warn("child result relay claim renewal failed"
                        + " tenant={} parent={} run={}", row.tenantId(),
                        row.parentSessionId(), row.childRunId(), error));
        try (renewal) {
            step(pending, row, parentStatus, now);
        }
    }

    private void step(PendingChild pending, RelayRow row, String parentStatus,
            long now) {
        // Retirement authorization never reads the discovery page's own
        // captured delivery — another worker can have settled the record
        // between the page and this claim, and a verdict on the stale
        // snapshot either relaunches or abandons owed work. Anything
        // below that decides by settlement reads the committed truth now.
        String delivery = relayStore.deliveryState(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (delivery == null) {
            delivery = pending.deliveryState();
        }
        // A parent that is closing or gone gets no acceptance, no wake and
        // no revival: the original result stays, classified, on this side.
        // A retained close debt outlives that classification — the child
        // Session owes its close whoever the parent's writer was, so the
        // debt arm runs before the orphaned early-out could erase it.
        if (!"ACTIVE".equals(parentStatus)
                && !"close_debt".equals(row.state())) {
            // A child Workspace admitted while the parent began closing
            // can postdate the cascade's look: it is discarded here too.
            discardChildWorkspace(row);
            // Whichever side of the parent-first race lands next, a standing
            // child always keeps its one discoverable holder: `orphaned`
            // now only closes out children that no longer stand (null or
            // already terminated), never one the record's own writer can
            // still owe. Debt on restart-capable or replay-request,
            // orphaned only when nobody is left to own anything further.
            String child = row.childSessionId() != null
                    ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            if (child != null
                    && childSessionNeedsClose(row.tenantId(), child)) {
                relayStore.advance(row, owner, "close_debt", child,
                        HEARTBEAT_MS,
                        "close debt retained at parent "
                                + (parentStatus == null ? "gone"
                                        : parentStatus),
                        LEASE_MS, now);
                return;
            }
            relayStore.classify(row, owner, "orphaned",
                    parentStatus == null ? "parent session is gone"
                            : "parent session is " + parentStatus,
                    now);
            return;
        }
        // A settled-failed record whose terminal-classification write
        // never landed is discovered by the settled arm too, and it is
        // owed reconciliation, never a fresh walk: re-entering `create`
        // here relaunches work already recorded as never started, and
        // re-entering `watch`/`deliver` re-settles an already-terminal
        // record into a refusal loop. The owed residue is at most the
        // child Session's close, so it gets exactly that — parked debt
        // for a standing child, `unknown` where none stands.
        if ("cancelled".equals(delivery)
                && !"close_debt".equals(row.state())) {
            String child = row.childSessionId() != null
                    ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            if (child != null
                    && childSessionNeedsClose(row.tenantId(), child)) {
                relayStore.advance(row, owner, "close_debt", child,
                        HEARTBEAT_MS,
                        "close debt retained over a settled record",
                        LEASE_MS, now);
                return;
            }
            relayStore.classify(row, owner, "unknown",
                    "record settled while the ledger walked "
                            + row.state(), now);
            return;
        }
        // H4f: a committed stop request (a public task cancel, recorded on
        // the run by the parent authority) is honored here, by the worker
        // that owns the child's walk, before any arm could start, watch or
        // fail it — never by a second driver racing this ledger row.
        // A delivering row's run already settled with its result.
        if (!"close_debt".equals(row.state())
                && !"delivering".equals(row.state())) {
            try {
                ChildResultRelayStore.StopState stop = relayStore.stopState(
                        row.tenantId(), row.parentSessionId(),
                        row.childRunId());
                if (stop != null && stop.stopRequested() && !stop.ended()
                        && stopChild(row, now)) {
                    return;
                }
            } catch (RuntimeException error) {
                defer(row, error, now);
                return;
            }
        }
        try {
            switch (row.state()) {
                case "creating" -> create(row, pending, now);
                case "binding" -> bind(row, now);
                case "watching" -> watch(row, pending, now);
                case "delivering" -> deliver(row, now);
                case "close_debt" -> dischargeCloseDebt(row, now);
                default -> {
                    return;
                }
            }
        } catch (RuntimeException error) {
            defer(row, error, now);
        }
    }

    /**
     * H4f: stops a run whose stop request committed while it still runs.
     * A run that never minted a child settles unstarted without creating
     * one; a child whose Turn is accepted or running has that Turn
     * cancelled through the child's own command line, and a cancelling
     * Turn is only waited on, both on the heartbeat; a child whose Turn
     * was cancelled — or failed after a cancel took effect on it — has
     * its close admitted and the run settles {@code cancelled} by
     * {@code stop_requested}, with the start pairing its committed
     * evidence proves. A natural outcome that arrived first wins — a
     * completed Turn delivers its result, a failed one no cancel reached
     * settles {@code child_failed} — through the ordinary walk,
     * and the request stays recorded on the settled run. Returns false
     * exactly then. H4d-b: a child's message turns are its work too
     * (decision 8) and never become API Turns, so its journal decides
     * alongside the Turn: a message input still waiting or running is
     * stopped through the child's message route first, and the newest
     * settled turn, API or message, is the outcome.
     */
    private boolean stopChild(RelayRow row, long now) {
        String child = row.childSessionId() != null ? row.childSessionId()
                : relayStore.findLineageChild(row.tenantId(),
                        row.parentSessionId(), row.childRunId());
        if (child == null) {
            // Nothing minted: the run settles unstarted. The commit-time
            // verdict/mint gate refuses this pairing if a creation lands
            // first, and the deferred retry then names the child.
            settleStopped(row, null, false, true, false, now);
            return true;
        }
        ChildResultRelayStore.TurnLine turn = ChildDispatchEvidence.originalTurn(relayStore, row, child);
        if (turn == null) {
            throw new RelayRetry("child Session has no Turn yet");
        }
        boolean taskCompleted = "COMPLETED".equals(turn.status());
        // Only for a bound child: a creation whose answer was lost replays
        // through create(), which refuses a row whose finish was asked.
        if (taskCompleted && row.childSessionId() != null) {
            askMerge(row);
        }
        ChildResultRelayStore.JournalTurns journal =
                relayStore.hasSessionMessages(row.tenantId(), child)
                        ? relayStore.journalTurns(row.tenantId(), child)
                        : null;
        boolean messagesOwed = journal != null
                && journal.pendingMessageInputs() > 0;
        ChildResultRelayStore.SettledTurn last = journal == null ? null
                : journal.lastSettled();
        // A COMPLETED Turn, or a FAILED one no cancel ever reached, is the
        // child's own outcome and keeps its ordinary settlement. A Turn a
        // cancel took effect on (it entered CANCELLING) may still end
        // FAILED — a cancel landing mid-recovery fails the Turn — and that
        // end is the stop's: it settles cancelled like a CANCELLED one.
        String status = turn.status();
        boolean stoppedHere = "FAILED".equals(status)
                && relayStore.turnCancelRequested(row.tenantId(), child,
                        turn.turnId());
        if (last != null && "session_message".equals(last.source())
                && TERMINAL_TURNS.contains(status)) {
            // A message turn settled after the task: its end is the
            // child's, and only a cancelled one is the stop's.
            status = "completed".equals(last.outcome()) ? "COMPLETED"
                    : "cancelled".equals(last.outcome()) ? "CANCELLED"
                            : "FAILED";
            stoppedHere = false;
        }
        if (messagesOwed && TERMINAL_TURNS.contains(turn.status())
                && now - journal.lastActivityAt() >= MESSAGE_TURN_WAIT_MS) {
            // A message input no turn took within the bound (a blocked
            // child) holds the stop no longer than it would hold the
            // settlement (decision 8): the stop takes effect, and the
            // child's close cancels what is left.
            messagesOwed = false;
            status = "CANCELLED";
            stoppedHere = false;
        }
        if (!messagesOwed && ("COMPLETED".equals(status)
                || "FAILED".equals(status) && !stoppedHere)) {
            return false;
        }
        if (messagesOwed || !"CANCELLED".equals(status) && !stoppedHere) {
            RuntimeException stopFailure = null;
            if (messagesOwed) {
                // The child's waiting message inputs settle cancelled and a
                // message turn in flight is aborted; the journal shows when
                // nothing is left, on a later heartbeat.
                Map<String, Object> stop = new LinkedHashMap<>();
                stop.put("operationId", UUID.randomUUID().toString());
                stop.put("kind", "stop");
                // The stop goes first: its own load carries it, so a child
                // the Harness no longer holds is attached with its message
                // inputs stopped before the Turn cancel's load can start one.
                try {
                    harness.runMessageOperation(row.tenantId(), child, stop);
                } catch (HarnessHttpFailure error) {
                    // A child that waits on its recovery, is closing, or is
                    // out of cold-open slots takes no stop yet: the
                    // heartbeat asks again, spending no attempt, and the
                    // bound above ends the wait. A teardown that cannot
                    // finish escalates to hosted_session_teardown_blocked,
                    // which is a real fault and spends the attempt budget.
                    if (!"hosted_turn_recovery_required"
                            .equals(error.getErrorCode())
                            && !"hosted_session_closing"
                                    .equals(error.getErrorCode())
                            && !"hosted_session_open_busy"
                                    .equals(error.getErrorCode())) {
                        stopFailure = error;
                    }
                } catch (RuntimeException error) {
                    stopFailure = error;
                }
            }
            // Only an accepted or running Turn takes the cancel; one that
            // is already cancelling owns its outcome — look again on the
            // heartbeat rather than re-driving a command with no effect.
            if ("ACCEPTED".equals(turn.status())
                    || "RUNNING".equals(turn.status())) {
                sessions.cancelChildTurn(row.tenantId(),
                        row.parentSessionId(), child, row.childRunId(),
                        turn.turnId());
            }
            if (stopFailure != null) {
                throw stopFailure;
            }
            relayStore.scheduleRetry(row, owner, HEARTBEAT_MS, LEASE_MS, now);
            return true;
        }
        // A child the lineage names but the row never bound — its creation
        // answer was lost — is bound first: a finish recorded on an unbound
        // row would meet the creation's replay, which refuses a row whose
        // finish was asked, looping the stop into the give-up chain. The
        // stop stays committed; a later pass settles it bound.
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "binding", child, 0, null,
                    LEASE_MS, now);
            return true;
        }
        // The child's work was cancelled before any result. The settling revision
        // parses only over a chain whose attach committed, so the start
        // pairing comes from the record's own evidence, replayed if lost.
        boolean started = reconcileAttach(row, child);
        boolean closed = closeChild(row, child, now);
        settleStopped(row, child, started, closed, taskCompleted, now);
        return true;
    }

    /**
     * The cancelled settlement of a stopped run, then its ledger close. A
     * worktree run's child Workspace is discarded (#13753 I2), unless its
     * task Turn completed before the stop (a message turn the stop
     * cancelled, or a message wait that ran out, ended the run): its merge
     * is asked instead, and the stop waits for the row's outcome, so a
     * merge never lands after the parent was told the run ended. A discard
     * that came first keeps its place and is never waited for.
     */
    private void settleStopped(RelayRow row, String child, boolean started,
            boolean closed, boolean taskCompleted, long now) {
        if (!childWorkspaceFinished(row, taskCompleted)) {
            awaitMerge(row, now);
            return;
        }
        Map<String, Object> cancel = new LinkedHashMap<>();
        cancel.put("operationId", UUID.randomUUID().toString());
        cancel.put("kind", "close_scope");
        cancel.put("childRunId", row.childRunId());
        cancel.put("started", started);
        if (child != null && !started) {
            // A minted, never-started child dies named, as on the close
            // cascade: the lineage's own close story stays discoverable.
            cancel.put("childSessionId", child);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                cancel);
        finishOrRetainDebt(row, child, closed, "done",
                "stopped on its committed stop request", now);
    }

    /** The child Session still stands in an owning state: its row must
     * exist and be short of CLOSED/DELETED (a close already in flight
     * counts — the retained admission replays it idempotently). */
    private boolean childSessionNeedsClose(String tenantId, String child) {
        String status = relayStore.sessionStatus(tenantId, child);
        return status != null && !"CLOSED".equals(status)
                && !"DELETED".equals(status);
    }

    private void create(RelayRow row, PendingChild pending, long now) {
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        String inputResource = body.required("inputRef")
                .required("resourceId").asText();
        JsonNode envelope = readJson(
                relayStore.readResource(pending.tenantId(), pending.parentSessionId(), inputResource),
                "child launch envelope");
        // #13803 (K1): the record's kind selects the launch envelope —
        // never its shape: a child_agent launch is a prompt, a workflow
        // launch is the workflow the parent pinned and its arguments. A
        // body written before the kind taxonomy has no kind field; such a
        // row is a child agent by construction, so the default is not a
        // guess — only a present kind selects another envelope.
        String kind = body.path("kind").asText("child_agent");
        JsonNode environment = envelope.get("shellEnvironment");
        JsonNode hostInstructions = envelope.get("hostInstructionsRef");
        JsonNode disabledSkills = envelope.get("disabledSkills");
        CommandAdmission admission;
        switch (kind) {
            case "workflow" -> {
                JsonNode definition = envelope.required("definition");
                JsonNode args = envelope.get("args");
                try {
                    admission = sessions.createWorkflowChildSession(
                            pending.tenantId(), pending.parentSessionId(),
                            pending.childRunId(),
                            definition.required("definitionId").asText(),
                            definition.required("definitionRevision").asLong(),
                            definition.required("definitionDigest").asText(),
                            envelope.required("script").asText(),
                            args == null || args.isNull() ? null
                                    : mapper.convertValue(args, Object.class), environment, hostInstructions,
                            disabledSkills);
                } catch (ManagedAgentException refused) {
                    if ("child_parent_unavailable".equals(refused.getCode())) {
                        failCreation(row, refused.getCode(), now);
                        return;
                    }
                    throw refused;
                }
            }
            case "child_agent" -> {
                String description = envelope.required("description").asText();
                String prompt = envelope.required("prompt").asText();
                JsonNode predecessor = body.path("predecessorChildRunId");
                if (predecessor.isTextual()) {
                    prompt = continuationPrompt(pending,
                            predecessor.textValue(), prompt);
                }
                String workspaceMode = childWorkspaceMode(body);
                String declared = body.path("workspaceMode").asText();
                if (workspaceMode == null && !declared.isEmpty()
                        && !"shared".equals(declared)) {
                    // A mode this relay does not know is never run as
                    // shared: a child meant to be isolated must not get
                    // the parent's tree.
                    failCreation(row, "child workspace mode " + declared
                            + " is not served here", now);
                    return;
                }
                boolean isolated = workspaceMode != null;
                if (isolated && !childWorkspaceReady(row, workspaceMode,
                        now)) {
                    return;
                }
                try {
                    admission = environment != null || hostInstructions != null || disabledSkills != null
                            ? sessions.createChildSession(pending.tenantId(), pending.parentSessionId(),
                                    pending.childRunId(), description, prompt, isolated,
                                    envelope.get("publicLaunch"), environment, hostInstructions, disabledSkills)
                            : envelope.has("publicLaunch")
                            ? sessions.createPublicChildSession(pending.tenantId(), pending.parentSessionId(),
                                    pending.childRunId(), description, prompt, envelope.required("publicLaunch"))
                            : sessions.createChildSession(pending.tenantId(), pending.parentSessionId(),
                                    pending.childRunId(), description, prompt, isolated);
                } catch (ManagedAgentException refused) {
                    // A new child only (a replay answers before this
                    // check): the row moved off the parent's binding or was
                    // asked to finish since it read ready, and it never
                    // becomes ready again.
                    if ("child_parent_unavailable".equals(refused.getCode())) {
                        failCreation(row, refused.getCode(), now);
                        return;
                    }
                    if (!isolated || !"child_workspace_not_ready"
                            .equals(refused.getCode())) {
                        throw refused;
                    }
                    failCreation(row, refused.getCode(), now);
                    return;
                }
            }
            default -> throw new IllegalStateException(
                    "child result relay cannot create kind " + kind);
        }
        relayStore.advance(row, owner, "binding", admission.sessionId(), 0,
                null, LEASE_MS, now);
    }

    /**
     * H4d-b: a continuation runs in a new child Session, so its first input
     * carries the chain's history — each earlier run's instruction and
     * result from the parent's own committed records, oldest first — and
     * then the new instruction. The history is bounded below the Hosted
     * prompt bound by leaving the oldest runs out (the newest one is cut
     * instead when it alone does not fit), and it is composed only from
     * committed records, so a replayed creation names the same input.
     */
    private String continuationPrompt(PendingChild pending,
            String predecessorId, String message) {
        List<String[]> runs = new ArrayList<>();
        String id = predecessorId;
        while (id != null && runs.size() < CONTINUATION_CHAIN_LIMIT) {
            JsonNode run = relayStore.childRunBody(pending.tenantId(),
                    pending.parentSessionId(), id);
            if (run == null || !run.path("resultRef").isObject()) {
                throw new RelayRetry("continued run " + id
                        + " has no readable result yet");
            }
            String instruction = readJson(relayStore.readResource(
                    pending.tenantId(), pending.parentSessionId(), run.required("inputRef")
                            .required("resourceId").asText()),
                    "continued run's launch envelope")
                    .required("prompt").asText();
            String result = relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                    run.required("resultRef").required("resourceId")
                            .asText());
            if (result == null) {
                throw new RelayRetry("continued run " + id
                        + "'s result is not readable yet");
            }
            // The earlier texts are data inside the history's own markup:
            // escaped, so no earlier result can close a block or forge the
            // next instruction.
            runs.add(new String[] {escapeXml(instruction), escapeXml(result)});
            JsonNode previous = run.path("predecessorChildRunId");
            id = previous.isTextual() ? previous.textValue() : null;
        }
        String head = "This continues your earlier work on this task. Your"
                + " earlier instructions and results follow, oldest first;"
                + " the oldest are left out when they do not fit.\n\n";
        String tail = "Your next instruction:\n" + message;
        int budget = CONTINUATION_INPUT_BYTES - jsonBytes(head + tail);
        List<String> blocks = new ArrayList<>();
        for (String[] run : runs) {
            String block = earlierRun(run[0], run[1]);
            if (jsonBytes(block) <= budget) {
                blocks.add(block);
                budget -= jsonBytes(block);
                continue;
            }
            if (blocks.isEmpty()) {
                String instruction = fit(run[0], budget / 3);
                blocks.add(earlierRun(instruction, fit(run[1],
                        budget - jsonBytes(earlierRun(instruction, "")))));
            }
            break;
        }
        Collections.reverse(blocks);
        return head + String.join("", blocks) + tail;
    }

    private static String earlierRun(String instruction, String result) {
        return "<earlier-run>\n<instruction>\n" + instruction
                + "\n</instruction>\n<result>\n" + result
                + "\n</result>\n</earlier-run>\n\n";
    }

    /** The longest code-point prefix of {@code text} that fits {@code
     * budget} JSON bytes together with its truncation marker, never ending
     * inside an escaped entity. */
    private String fit(String text, int budget) {
        String marker = "\n… (truncated)";
        if (jsonBytes(text) <= budget) {
            return text;
        }
        int[] points = text.codePoints().toArray();
        int low = 0;
        int high = points.length;
        while (low < high) {
            int middle = (low + high + 1) >>> 1;
            if (jsonBytes(new String(points, 0, middle) + marker) <= budget) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        String kept = new String(points, 0, low);
        int entity = kept.lastIndexOf('&');
        if (entity > kept.lastIndexOf(';')) {
            kept = kept.substring(0, entity);
        }
        return kept + marker;
    }

    private static String escapeXml(String text) {
        return StringUtils.replaceEach(text, new String[] {"&", "<", ">"},
                new String[] {"&amp;", "&lt;", "&gt;"});
    }

    /**
     * The run's fixed `workspaceMode`, when it names a child Workspace: a
     * `worktree` that merges back (#13753 I2) or a read-only `snapshot`
     * that is always discarded (I3). Null for a `shared` run.
     */
    private static String childWorkspaceMode(JsonNode body) {
        String mode = body.path("workspaceMode").asText();
        return ChildWorkspaceStore.WORKTREE.equals(mode)
                || ChildWorkspaceStore.SNAPSHOT.equals(mode) ? mode : null;
    }

    /**
     * An isolated run's child Workspace before its child exists (#13753 I2),
     * a worktree or a snapshot alike (I3):
     * the preparation is requested, never run here — the child Workspace
     * scan runs its Git — and looked at again on the heartbeat at no cost.
     * A ready Workspace lets the creation go on. One that can never become
     * ready (a refused layout, a blocked preparation, a host without the
     * capability, a parent without a binding) settles the run as a
     * creation that never started, and its row is asked to discard.
     */
    private boolean childWorkspaceReady(RelayRow row, String workspaceMode,
            long now) {
        ChildWorkspaceStore.Row workspace;
        try {
            workspace = childWorkspaces.request(row.tenantId(),
                    row.parentSessionId(), row.childRunId(), workspaceMode);
        } catch (ManagedAgentException refused) {
            if (!"child_workspace_unsupported".equals(refused.getCode())
                    && !"child_parent_unavailable".equals(refused.getCode())) {
                throw refused;
            }
            // A row an earlier attempt admitted still owes its discard,
            // which needs no capability to record (failCreation asks).
            failCreation(row, refused.getCode(), now);
            return false;
        }
        switch (workspace.state()) {
            case ChildWorkspaceStore.READY -> {
                if (workspace.finishRequest() == null) {
                    return true;
                }
                // A creation never binds a row whose finish was asked; a
                // merge asked first yields to the discard.
                failCreation(row, "child Workspace finish requested before"
                        + " its child", now);
                return false;
            }
            case ChildWorkspaceStore.PREPARING -> {
                relayStore.scheduleRetry(row, owner, HEARTBEAT_MS,
                        LEASE_MS, now);
                return false;
            }
            default -> {
                failCreation(row, workspace.outcomeCode() == null
                        ? "child Workspace " + workspace.state()
                        : workspace.outcomeCode(), now);
                return false;
            }
        }
    }

    /**
     * The run never started: no child exists, so nothing is owed a close,
     * and its child Workspace is asked to discard. A child whose creation
     * answer was lost is not that: the ordinary retries and the give-up
     * chain settle it as started.
     */
    private void failCreation(RelayRow row, String reason, long now) {
        if (relayStore.findLineageChild(row.tenantId(), row.parentSessionId(),
                row.childRunId()) != null) {
            throw new RelayRetry("a child exists for a creation judged"
                    + " unable to start");
        }
        discardChildWorkspace(row);
        Map<String, Object> fail = new LinkedHashMap<>();
        fail.put("operationId", UUID.randomUUID().toString());
        fail.put("kind", "fail");
        fail.put("childRunId", row.childRunId());
        fail.put("stopReason", "creation_failed");
        fail.put("started", false);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(), fail);
        relayStore.classify(row, owner, "done",
                "child Workspace not prepared: " + reason, now);
    }

    /**
     * Asks the run's child Workspace, if it has one, to discard (#13753
     * I2). The request is durable and runs once the child Session is
     * closed; a refusal meaning the row already settled — merged,
     * discarded, a merge already running, no row at all — is not owed.
     */
    private void discardChildWorkspace(RelayRow row) {
        if (childWorkspaces.find(row.tenantId(), row.parentSessionId(),
                row.childRunId()) == null) {
            return;
        }
        try {
            childWorkspaces.requestFinish(row.tenantId(), row.parentSessionId(),
                    row.childRunId(), ChildWorkspaceStore.DISCARD);
        } catch (ManagedAgentException refused) {
            if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                throw refused;
            }
        }
    }

    /** The receipt's conflict paths, JSON-encoded, stay within this. */
    static final int MAX_RECEIPT_PATH_BYTES = 16 * 1024;

    private int jsonBytes(String text) {
        try {
            return mapper.writeValueAsBytes(text).length;
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("A conflict path is not serializable", error);
        }
    }

    /**
     * Settles a finished run's child Workspace (#13753 I2): a merge already
     * asked keeps its place, a child that completed a Turn has its work
     * merged (as a shared child's writes would stay), and any other end
     * discards. A snapshot has no work to keep and always discards (I3).
     * Refusals meaning the row already settled are not owed.
     * Answers whether the run may settle now: a merge holds it until the
     * row records the outcome, so the merge never lands after the parent
     * was told the run ended; a discard is never waited for.
     */
    private boolean childWorkspaceFinished(RelayRow row, boolean completed) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null) {
            return true;
        }
        if (!ChildWorkspaceStore.MERGE.equals(workspace.finishRequest())) {
            try {
                workspace = childWorkspaces.requestFinish(row.tenantId(),
                        row.parentSessionId(), row.childRunId(),
                        completed && !workspace.snapshot()
                                ? ChildWorkspaceStore.MERGE
                                : ChildWorkspaceStore.DISCARD);
            } catch (ManagedAgentException refused) {
                if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                    throw refused;
                }
                return true;
            }
        }
        return !ChildWorkspaceStore.MERGE.equals(workspace.finishRequest())
                || workspace.outcomeCode() != null;
    }

    /**
     * A merge the run waits for (#13753 I2) is looked at again on the
     * heartbeat at no cost, or at the close-debt cadence on a host that
     * cannot run it — one without the close capability or without child
     * Workspace steps — until a host that can records the outcome.
     */
    private void awaitMerge(RelayRow row, long now) {
        long wait = childCloses.closeSupported() && childWorkspaces.capable()
                ? HEARTBEAT_MS : CLOSE_DEBT_IDLE_MS;
        // The hold costs no attempt and writes nothing else: name what the
        // run waits for. The slow cadence means no host here can run the
        // merge, so it warns; a heartbeat wait is a merge in flight, which
        // lands within scans.
        String waiting = "child result relay waits for its child Workspace's"
                + " merge tenant={} parent={} run={} nextLookMillis={}";
        if (wait == CLOSE_DEBT_IDLE_MS) {
            LOG.warn(waiting, row.tenantId(), row.parentSessionId(),
                    row.childRunId(), wait);
        } else {
            LOG.debug(waiting, row.tenantId(), row.parentSessionId(),
                    row.childRunId(), wait);
        }
        relayStore.scheduleRetry(row, owner, wait, LEASE_MS, now);
    }

    /**
     * Records the merge of a worktree child as soon as its task Turn is
     * seen completed (#13753 I2), even while message turns still run:
     * whatever ends the run later merges that work, so a parent's close
     * meanwhile pins it instead of discarding it. Only recorded, never
     * waited for here; the row runs it once the child is closed. A snapshot
     * never merges (I3).
     */
    private void askMerge(RelayRow row) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null || workspace.snapshot()
                || workspace.finishRequest() != null
                || !ChildWorkspaceStore.READY.equals(workspace.state())) {
            return;
        }
        try {
            childWorkspaces.requestFinish(row.tenantId(), row.parentSessionId(),
                    row.childRunId(), ChildWorkspaceStore.MERGE);
        } catch (ManagedAgentException refused) {
            // A discard that came first keeps its place.
            if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                throw refused;
            }
        }
    }

    private static final Set<String> SETTLED_FINISH_REFUSALS =
            Set.of("child_workspace_conflict",
                    "child_workspace_finishing", "child_workspace_not_found");

    private void bind(RelayRow row, long now) {
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "creating", null, 0,
                    "creation answer lost", LEASE_MS, now);
            return;
        }
        ChildDispatchEvidence evidence = dispatchEvidence(row, row.childSessionId(), false);
        RuntimeBindingRecord binding = evidence.binding();
        if (binding == null) {
            // A binding that never appears is not always a wait: the child's
            // Session load can fail before it acquires a Runtime at all (a
            // refused profile, an unreadable inherited configuration), and
            // the coordinator then settles that Turn FAILED with no dispatch
            // ever sent. Such a child will never bind, and `watching` -- the
            // only arm that reads the child's Turn -- is unreachable from
            // here, so retrying the binding alone would hide a decided
            // failure until the parent's Turn hits its deadline with no
            // output at all (#17261). Read the Turn the same way `watch`
            // does and let the proven pre-admission terminal shape settle
            // through the ordinary give-up chain, which already pairs
            // `creation_failed` with the child's own committed evidence.
            // A live Turn (enqueued, or dispatched) is still a genuine wait:
            // only preAdmissionTerminal() may decide anything here.
            ChildResultRelayStore.TurnLine childTurn = evidence.turn();
            if (childTurn != null && childTurn.preAdmissionTerminal()) {
                settleThenClassifyGaveUp(row, new RelayRetry(
                        "child Turn " + childTurn.status()
                                + " before admission without a Runtime"
                                + " binding: " + childTurn.errorCode()), now);
                return;
            }
            if (childTurn != null && childTurn.completedAt() != null && childTurn.dispatched()) {
                throw new RelayRetry("terminal child Turn has no answerable dispatch Runtime; reconciliation required");
            }
            throw new RelayRetry("child runtime binding is not visible yet");
        }
        String generation = Long.toString(binding.getGeneration());
        Map<String, Object> operation = new LinkedHashMap<>();
        operation.put("operationId", UUID.randomUUID().toString());
        operation.put("kind", "dispatch_started");
        operation.put("childRunId", row.childRunId());
        operation.put("dispatchId", row.creationKey());
        operation.put("runtimeBindingId", binding.getBindingId());
        operation.put("generation", generation);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                operation);
        Map<String, Object> attach = new LinkedHashMap<>();
        attach.put("operationId", UUID.randomUUID().toString());
        attach.put("kind", "attach");
        attach.put("childRunId", row.childRunId());
        attach.put("childSessionId", row.childSessionId());
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                attach);
        relayStore.advance(row, owner, "watching", row.childSessionId(), 0,
                null, LEASE_MS, now);
    }

    private void watch(RelayRow row, PendingChild pending, long now) {
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "creating", null, 0,
                    "creation answer lost", LEASE_MS, now);
            return;
        }
        ChildResultRelayStore.TurnLine turn = ChildDispatchEvidence.originalTurn(relayStore, row, row.childSessionId());
        if (turn == null) {
            throw new RelayRetry("child Session has no Turn yet");
        }
        String status = turn.status();
        String turnId = turn.turnId();
        long completedAt = turn.completedAt() == null ? 0L
                : turn.completedAt();
        // #14387: the coordinator refused to re-drive this workflow Turn —
        // the Harness generation running it was lost and the in-process
        // run's outcome stays unwitnessed. Settle the record blocked and
        // classify unknown: never re-executed, never failed as if its
        // outcome were observed. A CANCELLING Turn keeps its mark but is
        // the coordinator's in-flight cancel — its real end is the user's
        // cancel settlement, so the blocked branch waits it out.
        if (!TERMINAL_TURNS.contains(status)
                && !"CANCELLING".equals(status)
                && AgentStateStore.WORKFLOW_RECOVERY_BLOCKED.equals(
                        turn.errorCode())) {
            settleRecoveryBlocked(row, now);
            return;
        }
        boolean journalTurn = false;
        Integer messageCount = null;
        if ("COMPLETED".equals(status) || "CANCELLED".equals(status)
                || "FAILED".equals(status)) {
            if ("COMPLETED".equals(status)) {
                askMerge(row);
            }
            // H4d-b: the child's result is its newest settled API or message
            // turn, and only once nothing on its edge is still on its way.
            // The journal is read first: a turn that messages the parent
            // commits that outbox entry before it settles, so the edge read
            // after it misses nothing a settled turn sent. A message waiting
            // for its turn holds the settlement — the message relay's
            // reconciliation reloads a child a replaced Harness dropped —
            // but not past MESSAGE_TURN_WAIT_MS without any journal event.
            ChildResultRelayStore.JournalTurns journal = journalTurns(row);
            if (journal != null && journal.pendingMessageInputs() > 0) {
                if (now - journal.lastActivityAt() < MESSAGE_TURN_WAIT_MS) {
                    relayStore.scheduleRetry(row, owner, HEARTBEAT_MS,
                            LEASE_MS, now);
                    return;
                }
                // The wait ran out with a message the child never answered:
                // it fails, never settling from an earlier turn's result,
                // which would report the message as acted on.
                status = "FAILED";
            } else if (journal != null) {
                ChildResultRelayStore.SettledTurn last = journal.lastSettled();
                if (last != null && "session_message".equals(last.source())) {
                    status = "completed".equals(last.outcome()) ? "COMPLETED"
                            : "FAILED";
                    turnId = last.turnId();
                    completedAt = last.settledAt();
                    journalTurn = true;
                }
            }
            ChildResultRelayStore.EdgeMessages edge = relayStore.edgeMessages(
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    row.childSessionId());
            // A parent's message the child received after the journal read
            // is one that read never saw waiting: watch again.
            boolean unseen = edge.receivedToChild().stream().anyMatch(
                    input -> journal == null
                            || !journal.messageInputs().contains(input));
            if (edge.undelivered() > 0 || unseen) {
                relayStore.scheduleRetry(row, owner, HEARTBEAT_MS,
                        LEASE_MS, now);
                return;
            }
            messageCount = edge.toChild();
        }
        try {
            settleFrom(row, pending, status, turnId, completedAt, journalTurn,
                    messageCount, "COMPLETED".equals(turn.status()), now);
        } catch (HarnessHttpFailure error) {
            if (!"child_messages_pending".equals(error.getErrorCode())) {
                throw error;
            }
            // A message opened after the reads above: watch again.
            relayStore.scheduleRetry(row, owner, HEARTBEAT_MS, LEASE_MS, now);
        }
    }

    /** The child's journal turns, or null for a child that holds no
     * session message: no message turn ran there, so H4b's API Turn result
     * stands and its journal is never read. */
    private ChildResultRelayStore.JournalTurns journalTurns(RelayRow row) {
        if (!relayStore.hasSessionMessages(row.tenantId(),
                row.childSessionId())) {
            return null;
        }
        return relayStore.journalTurns(row.tenantId(), row.childSessionId());
    }

    private void settleFrom(RelayRow row, PendingChild pending,
            String status, String turnId, long completedAt,
            boolean journalTurn, Integer messageCount, boolean taskCompleted,
            long now) {
        if (settledAlready(row, pending, status, now)) {
            return;
        }
        switch (status) {
            case "COMPLETED" -> complete(row, pending, status, turnId,
                    completedAt, journalTurn, messageCount, now);
            case "CANCELLED", "FAILED" -> {
                // Close before the fail commit: a faltered admission now
                // parks the row while delivery is still discoverable; the
                // fail commit itself moves delivery to `cancelled`, which
                // the discovery page keeps surfacing until the close has
                // durably admitted and classify lands. A host without the
                // close capability at all settles on time and keeps the
                // debt as close_debt instead.
                boolean closed = closeFinishedChild(row, now);
                // A child whose task Turn completed before a message turn
                // failed, or before a message it never answered ran out,
                // keeps its work as a give-up after a completed Turn does;
                // a merge asked earlier keeps its place. Either lands before
                // the failure is told.
                if (!childWorkspaceFinished(row, taskCompleted)) {
                    awaitMerge(row, now);
                    return;
                }
                Map<String, Object> fail = new LinkedHashMap<>();
                fail.put("operationId", UUID.randomUUID().toString());
                fail.put("kind", "fail");
                fail.put("childRunId", row.childRunId());
                fail.put("stopReason", "child_failed");
                fail.put("started", true);
                if (messageCount != null) {
                    fail.put("messageCount", messageCount);
                }
                harness.runChildOperation(row.tenantId(),
                        row.parentSessionId(), fail);
                finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                        "child Turn " + status, now);
            }
            // A running child is not a failed watch: look again after the
            // scan gap instead of eating the attempt budget — the lifetime
            // cap measures failures, never a child's own runtime.
            default -> relayStore.scheduleRetry(row, owner,
                    HEARTBEAT_MS, LEASE_MS, now);
        }
    }

    /**
     * #14387: the workflow child whose Harness generation was lost. The
     * execution's outcome is unwitnessed, so the record settles blocked —
     * {@code recovery_blocked} over {@code outcome_unknown} — never
     * re-executed, never failed as if observed. The close rides the same
     * capability rules as a failure's, and the ledger classifies unknown:
     * no result was ever proven.
     */
    private void settleRecoveryBlocked(RelayRow row, long now) {
        boolean closed = closeFinishedChild(row, now);
        // The workflow child shares the parent's workspace, so no merge is
        // owed — but the check is the settlement's, not the kind's: a
        // future isolated workflow child must wait for its discard here.
        if (!childWorkspaceFinished(row, false)) {
            awaitMerge(row, now);
            return;
        }
        Map<String, Object> blocked = new LinkedHashMap<>();
        blocked.put("operationId", UUID.randomUUID().toString());
        blocked.put("kind", "recovery_blocked");
        blocked.put("childRunId", row.childRunId());
        blocked.put("childSessionId", row.childSessionId());
        blocked.put("reason", "runtime_lost");
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                blocked);
        finishOrRetainDebt(row, row.childSessionId(), closed, "unknown",
                "workflow Turn recovery blocked", now);
    }

    /**
     * A settlement already committed (its reply was lost) stands: the
     * newest turn may have moved since, and a recomputed one — a result
     * over a failure, a failure over a result — would only conflict with
     * it. A committed result goes on to its acceptance; a committed
     * failure only owes the close and the classification.
     */
    private boolean settledAlready(RelayRow row, PendingChild pending,
            String status, long now) {
        if (!"COMPLETED".equals(status) && !"CANCELLED".equals(status)
                && !"FAILED".equals(status)) {
            return false;
        }
        JsonNode settled = relayStore.childRunBody(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (settled == null) {
            return false;
        }
        if (settled.path("resultRef").isObject()) {
            accept(row, pending, now);
            return true;
        }
        if ("failed".equals(settled.path("run").path("state").asText())) {
            boolean closed = closeFinishedChild(row, now);
            // Asks the discard; the answer is dropped because the failure
            // is already told: nothing is left to wait for.
            childWorkspaceFinished(row, false);
            finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                    "child run already failed", now);
            return true;
        }
        return false;
    }

    private void complete(RelayRow row, PendingChild pending, String status,
            String turnId, long completedAt, boolean journalTurn,
            Integer messageCount, long now) {
        // A merge already asked and still owed holds the result on its
        // own: wait without re-reading the result text, which the quota
        // arm measures with a full copy. The close admission stays ahead
        // of the wait — the merge runs only once the child is closed.
        ChildWorkspaceStore.Row owed = childWorkspaces.find(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (owed != null
                && ChildWorkspaceStore.MERGE.equals(owed.finishRequest())
                && owed.outcomeCode() == null) {
            closeFinishedChild(row, now);
            awaitMerge(row, now);
            return;
        }
        String text = journalTurn
                ? relayStore.journalTurnText(row.tenantId(),
                        row.childSessionId(), turnId)
                : relayStore.terminalResultText(row.tenantId(),
                        row.childSessionId(), turnId);
        if (text == null) {
            throw new RelayRetry(
                    "child Turn settled without an assistant result");
        }
        if (text.getBytes(StandardCharsets.UTF_8).length > MAX_RESULT_BYTES) {
            // The same done-arm debt as every sibling: the close lands
            // before any classification — and before the fail commit that
            // moves delivery to `cancelled` — so a faltered admission can
            // never strand the child Session behind a terminal row.
            boolean closed = closeFinishedChild(row, now);
            // The child completed: an over-bound answer is no reason to
            // lose its work, which lands before the failure is told.
            if (!childWorkspaceFinished(row, true)) {
                awaitMerge(row, now);
                return;
            }
            Map<String, Object> quota = new LinkedHashMap<>();
            quota.put("operationId", UUID.randomUUID().toString());
            quota.put("kind", "fail");
            quota.put("childRunId", row.childRunId());
            quota.put("stopReason", "quota_exceeded");
            quota.put("reason", "byte_limit");
            quota.put("started", true);
            harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                    quota);
            finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                    "child result exceeds the copy bound", now);
            return;
        }
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        ObjectNode receiptJson = mapper.createObjectNode()
                .put("childSessionId", row.childSessionId())
                .put("turnId", turnId)
                .put("status", status)
                .put("completedAt", completedAt);
        String workspaceMode = childWorkspaceMode(body);
        if (ChildWorkspaceStore.WORKTREE.equals(workspaceMode)) {
            JsonNode workspace = mergedChildWorkspace(row, now);
            if (workspace == null) {
                return;
            }
            receiptJson.set("workspace", workspace);
        } else if (ChildWorkspaceStore.SNAPSHOT.equals(workspaceMode)) {
            // A snapshot changed nothing (#13753 I3): its copy is discarded
            // once the child closes, nothing waits for that, and the
            // receipt has nothing to report.
            discardChildWorkspace(row);
        }
        String receipt = receiptJson.toString();
        Map<String, Object> commit = new LinkedHashMap<>();
        commit.put("operationId", UUID.randomUUID().toString());
        commit.put("kind", "commit_result");
        commit.put("childRunId", row.childRunId());
        commit.put("result", text);
        commit.put("receipt", receipt);
        if (messageCount != null) {
            commit.put("messageCount", messageCount);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                commit);
        accept(row, pending, now);
    }

    /** The acceptance of a committed result, on its completion arm. */
    private void accept(RelayRow row, PendingChild pending, long now) {
        // The acceptance rides the launch's own completion arm: a sent
        // child wakes the parent with a durable notification input; a
        // foreground child's acceptance commits alone and its answer
        // arrives through the original tool result, never a second wake.
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        boolean background = "sent"
                .equals(body.required("completion").asText());
        Map<String, Object> accept = new LinkedHashMap<>();
        accept.put("operationId", UUID.randomUUID().toString());
        accept.put("kind", "accept");
        accept.put("childRunId", row.childRunId());
        if (background) {
            JsonNode envelope = readJson(
                    relayStore.readResource(pending.tenantId(), pending.parentSessionId(), body
                            .required("inputRef").required("resourceId")
                            .asText()),
                    "child launch envelope");
            // The wake's label: a child agent carries its description, a
            // workflow names the pinned definition (#13803 K1). The kind
            // default matches create(): a body with no kind field is a
            // child agent written before the taxonomy.
            String description = "workflow".equals(
                    body.path("kind").asText("child_agent"))
                    ? envelope.required("definition")
                                    .required("definitionId").asText()
                            + "@"
                            + envelope.required("definition")
                                    .required("definitionRevision").asLong()
                    : envelope.required("description").asText();
            Map<String, Object> notification = new LinkedHashMap<>();
            notification.put("description", description);
            accept.put("notification", notification);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                accept);
        relayStore.advance(row, owner, "delivering", row.childSessionId(), 0,
                null, LEASE_MS, now);
    }

    /**
     * A completed worktree child merges before its result is committed
     * (#13753 I2): the merge is requested and the child's close admitted —
     * the merge runs once the child is closed — and the relay looks again
     * on the heartbeat, at no cost, until the row records an outcome. That
     * outcome becomes the receipt's `workspace`, built only from fields a
     * later discard leaves alone, so a replayed commit is byte-equal.
     * Answers null while the outcome is still owed. A host that lost its
     * close capability, or runs no child Workspace steps, waits at the
     * close-debt cadence: its merge cannot run here, and a result committed
     * without it would hide the child's work.
     */
    private JsonNode mergedChildWorkspace(RelayRow row, long now) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null) {
            throw new RelayRetry("worktree child has no child Workspace row");
        }
        if (workspace.outcomeCode() == null) {
            // Asked even on a host that cannot close the child: the request
            // is durable, so a parent's close meanwhile pins the work.
            try {
                childWorkspaces.requestFinish(row.tenantId(),
                        row.parentSessionId(), row.childRunId(),
                        ChildWorkspaceStore.MERGE);
            } catch (ManagedAgentException refused) {
                // A discard asked first (the parent closing) keeps its
                // place: the row then reports `discarded`.
                if (!"child_workspace_conflict".equals(refused.getCode())) {
                    throw refused;
                }
            }
            closeFinishedChild(row, now);
            awaitMerge(row, now);
            return null;
        }
        String code = workspace.outcomeCode();
        String outcome = switch (code) {
            case "merged", "conflicted", "discarded" -> code;
            default -> "blocked";
        };
        ObjectNode receipt = mapper.createObjectNode()
                .put("mode", "worktree")
                .put("childWorkspaceId", workspace.childWorkspaceId())
                .put("outcome", outcome)
                .put("code", code);
        if ("conflicted".equals(outcome)) {
            // The paths are names the child chose: their bytes are bounded
            // so the receipt always fits the parent's inline resource.
            var paths = receipt.putArray("conflictPaths");
            int bytes = 0;
            int omitted = 0;
            for (String path : workspace.conflictPaths()) {
                int size = jsonBytes(path) + 1;
                if (omitted > 0 || bytes + size > MAX_RECEIPT_PATH_BYTES) {
                    omitted++;
                    continue;
                }
                bytes += size;
                paths.add(path);
            }
            if (omitted > 0) {
                receipt.put("omittedConflictPaths", omitted);
            }
        }
        if (!"merged".equals(outcome) && workspace.resultCommit() != null) {
            receipt.put("resultRef", ChildWorktreeOperations.PIN_PREFIX
                    + workspace.childWorkspaceId() + "/result");
        }
        return receipt;
    }

    private void deliver(RelayRow row, long now) {
        if (row.childSessionId() != null && relayStore.childOwesHandover(
                row.tenantId(), row.childSessionId())) {
            // H4d-b: a message the child sent after the settlement's reads
            // (a later wake turn) still leaves before its Session closes;
            // the message relay's give-up bounds the wait.
            relayStore.scheduleRetry(row, owner, HEARTBEAT_MS, LEASE_MS, now);
            return;
        }
        Map<String, Object> accepted = new LinkedHashMap<>();
        accepted.put("operationId", UUID.randomUUID().toString());
        accepted.put("kind", "mark_accepted");
        accepted.put("childRunId", row.childRunId());
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                accepted);
        boolean closed = closeFinishedChild(row, now);
        finishOrRetainDebt(row, row.childSessionId(), closed, "done", null,
                now);
    }

    /** A run whose classification would be durable `done` owes its child
     * Session the close first: a `done` committed before that admission
     * exists would park the child with nothing owed anywhere — no ledger
     * scan and no operation row could ever find it again. The admission
     * is idempotent, a faltherd is owed and retried via the ordinary
     * relay defer, never settled on suspicion. A host that cannot close
     * Workspace Sessions at all differs from a faltered admission: no
     * retry here can ever land the close, so the settlement must not wait
     * on it — the caller retains the debt instead (false), parked as a
     * discoverable `close_debt` row that a later capable scan discharges.
     * Returns false only then; anything else either admitted or had no
     * child to close. */
    private boolean closeFinishedChild(RelayRow row, long now) {
        return closeChild(row, row.childSessionId(), now);
    }

    /** {@link #closeFinishedChild} for a child the row may not name yet. */
    private boolean closeChild(RelayRow row, String child, long now) {
        if (child == null) {
            return true;
        }
        if (!childCloses.closeSupported()) {
            return false;
        }
        try {
            childCloses.admitChildClose(row.tenantId(),
                    row.parentSessionId(), child, row.childRunId());
        } catch (RuntimeException error) {
            relayStore.advance(row, owner, row.state(), child,
                    0, "child close admission faltered", LEASE_MS, now);
            LOG.warn("child result relay's close admission for a done child"
                            + " faltered tenant={} parent={} run={} child={}"
                            + " — owed, retried on the ledger row; failure={}",
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    child, error.getMessage());
            throw error;
        }
        return true;
    }

    /** The terminal write of every settled arm: the row retires to its
     * proven classification either way. With its close admitted that is
     * all; without close capability the settled record already freed its
     * quota and the parent's next Turn, so only the close debt stays —
     * parked due on the heartbeat, named by the child id, still claimed,
     * and still discoverable, because a settled parent record is not the
     * child Session's close and discarding it would strand the ACTIVE
     * child with no durable owner anywhere. The classification never
     * depends on that capability: an `unknown` run stays `unknown`. */
    private void finishOrRetainDebt(RelayRow row, String child,
            boolean closed, String classification, String lastError,
            long now) {
        if (closed) {
            relayStore.classify(row, owner, classification, lastError, now);
            return;
        }
        relayStore.retainCloseDebt(row, owner, classification, child,
                HEARTBEAT_MS,
                "close debt retained: host cannot close a Workspace Session",
                LEASE_MS, now);
    }

    /** A retained close debt owes exactly one verb: admit the durable
     * close. No capability yet is a wait, not a failure — look again on
     * the heartbeat without eating the attempt budget; a faltered
     * admission parks as ever; the admission lands → terminal, with the
     * prior error line kept, because the record's own settled revision
     * (never this ledger state) is the consumption truth either way. */
    private void dischargeCloseDebt(RelayRow row, long now) {
        if (row.childSessionId() == null) {
            relayStore.classify(row, owner, "done", row.lastError(), now);
            return;
        }
        if (!childCloses.closeSupported()) {
            relayStore.scheduleRetry(row, owner, CLOSE_DEBT_IDLE_MS,
                    LEASE_MS, now);
            return;
        }
        // A debt whose child no longer stands is discharged by fact, not
        // retried by suspicion: admission would refuse permanently, and
        // nothing but this re-read can tell the two apart for days.
        if (!childSessionNeedsClose(row.tenantId(), row.childSessionId())) {
            relayStore.classify(row, owner, "done", row.lastError(), now);
            return;
        }
        try {
            childCloses.admitChildClose(row.tenantId(),
                    row.parentSessionId(), row.childSessionId(),
                    row.childRunId());
        } catch (RuntimeException error) {
            relayStore.advance(row, owner, "close_debt", row.childSessionId(),
                    0, "child close admission faltered", LEASE_MS, now);
            LOG.warn("child result relay's close-debt discharge faltered"
                            + " tenant={} parent={} run={} child={} — owed,"
                            + " retried on the ledger row; failure={}",
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    row.childSessionId(), error.getMessage());
            throw error;
        }
        relayStore.classify(row, owner, "done", row.lastError(), now);
    }

    private void defer(RelayRow row, RuntimeException error, long now) {
        if (error instanceof HarnessHttpFailure http
                && "hosted_session_open_busy".equals(http.getErrorCode())) {
            // The Harness is out of cold-open slots: a wait, not an attempt.
            relayStore.scheduleRetry(row, owner, HEARTBEAT_MS, LEASE_MS, now);
            return;
        }
        if (row.attempts() + 1 >= MAX_ATTEMPTS
                && !"close_debt".equals(row.state())) {
            // The close and the parent settlement outlive the bounded
            // retries, and this row is their only durable holder: the
            // give-up chain owes and retries on any refusal instead of
            // retiring the ledger with the debt still airborne.
            settleThenClassifyGaveUp(row, error, now);
            return;
        }
        long delay = Math.min(300_000L,
                1_000L * (1L << Math.min(row.attempts(), 8)));
        relayStore.defer(row, owner, delay, error.getMessage(), LEASE_MS, now);
    }

    /**
     * The give-up chain, attach truth first: the replayed `attach` op IS
     * the parent's committed dispatch/attach evidence — a replay landing
     * means the record really attached (the owed step commits cleanly
     * even after its reply was lost, and the ledger's own walk never
     * decides). Then the ordinary close admission, the settle with that
     * pairing, and only then the classification. Any refusal anywhere
     * owes through the ordinary defer; the row never retires with the
     * debt airborne. A host without close capability at all settles the
     * parent record on time (the give-up and its pairing are proven
     * facts, not capability-held) and retires the walk under its own
     * `unknown`; the settlement is nobody's close, so the owed admission
     * parks beside that classification on its own close-debt row, still
     * discoverable — the debt never stands in for the result's truth.
     * A worktree run whose merge was asked is the exception (#13753 I2):
     * the merge needs the child closed and holds the settlement, so that
     * run waits for a host that can close it.
     */
    private void settleThenClassifyGaveUp(RelayRow row,
            RuntimeException error, long now) {
        String resolvedChild;
        boolean closed;
        try {
            // Resolve the child BEFORE choosing the failure proof: a lost
            // relay session id is not evidence that execution never
            // began — the committed lineage row names the same child.
            String child = row.childSessionId() != null ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            ChildResultRelayStore.TurnLine last = child == null ? null
                    : ChildDispatchEvidence.originalTurn(relayStore, row, child);
            boolean started = reconcileAttach(row, child);
            // A no-child proof read before the create side resumed is only
            // pre-collapse evidence: a creation committing between that
            // read and this request turns creation_failed into a wrong
            // verdict over a running child. At the commit seam, re-read
            // what the file side can prove now; new evidence owes one more
            // bounded wait instead of the confidently wrong pairing.
            if (!started) {
                String lateChild = relayStore.findLineageChild(row.tenantId(),
                        row.parentSessionId(), row.childRunId());
                if (lateChild != null && !lateChild.equals(child)) {
                    throw new RelayRetry("child lineage materialized after"
                            + " the no-child proof");
                }
            }
            // One read of the capability feeds both decisions: reading it
            // twice could flip between the admit order and the retention
            // flag and silently lose the debt either way.
            boolean closeActionable = child != null
                    && childCloses.closeSupported();
            closed = child == null || closeActionable;
            if (closeActionable) {
                childCloses.admitChildClose(row.tenantId(),
                        row.parentSessionId(), child, row.childRunId());
            }
            // Giving up on the result never discards a bound child's
            // completed work: it lands as a shared child's writes would,
            // before the failure is told. A child the row never bound —
            // its creation answer was lost — is discarded instead: the
            // hold a merge would owe leaves the row `creating`, so the
            // next scan re-enters this chain and never settles.
            if (!childWorkspaceFinished(row, row.childSessionId() != null
                    && last != null && "COMPLETED".equals(last.status()))) {
                awaitMerge(row, now);
                return;
            }
            Map<String, Object> fail = new LinkedHashMap<>();
            fail.put("operationId", UUID.randomUUID().toString());
            fail.put("kind", "fail");
            fail.put("childRunId", row.childRunId());
            fail.put("stopReason", started ? "child_failed" : "creation_failed");
            fail.put("started", started);
            if (child != null) {
                // A minted child dies named: the terminal verdict carries
                // the Session the creation committed, so the close owed
                // it is never invented out of the ledger's absence later.
                fail.put("childSessionId", child);
            }
            harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                    fail);
            resolvedChild = child;
        } catch (RuntimeException settlementError) {
            LOG.warn("child result relay's give-up chain owes and retries"
                            + " tenant={} parent={} run={} — the row keeps"
                            + " the debt; failure={}", row.tenantId(),
                    row.parentSessionId(), row.childRunId(),
                    settlementError.getMessage(), settlementError);
            relayStore.defer(row, owner,
                    Math.min(300_000L,
                            1_000L * (1L << Math.min(row.attempts(), 8))),
                    settlementError.getMessage(), LEASE_MS, now);
            return;
        }
        finishOrRetainDebt(row, resolvedChild, closed, "unknown",
                error.getMessage(), now);
        LOG.warn("child result relay gives up tenant={} parent={}"
                        + " run={} after={} failure={} closeDebt={}",
                row.tenantId(), row.parentSessionId(), row.childRunId(),
                row.attempts(), error.getMessage(), !closed);
    }

    /**
     * Whether the parent's committed record PROVES the run started, read
     * from the record itself, never guessed from a wire answer. Rows
     * past the watch already proved it by their committed walk. A run
     * whose record still sits at `intent` never dispatched — `intent`'s
     * own successors are `dispatch_started` and `not_started_proven`,
     * and refusing code like `child_operation_...` carries no start
     * evidence whether 409 too, or sketchier. The window that committed
     * its child but lost the chain replays from the same evidence the
     * coordinator uses: the lineage names the child, the binding tells
     * the physical identity — anything unprovable simply defers, never
     * inventedverdicts.
     */
    private boolean reconcileAttach(RelayRow row, String child) {
        if ("watching".equals(row.state()) || "delivering".equals(row.state())) {
            return true;
        }
        String execution = relayStore.executionState(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (execution == null) {
            // Nothing written about the run at all: absence of commit
            // evidence itself is the proof of never-started.
            return false;
        }
        if ("not_started_proven".equals(execution)) {
            // The record already carries its own never-started proof:
            // the only truthful pairing left is the unstarted one.
            return false;
        }
        if ("intent".equals(execution)) {
            ChildDispatchEvidence evidence = child == null ? null : dispatchEvidence(row, child, true);
            ChildResultRelayStore.TurnLine childTurn = evidence == null ? null : evidence.turn();
            if (childTurn != null && !childTurn.dispatched()
                    && !childTurn.preAdmissionTerminal()) {
                // The Turn is enqueued, not failed: a live Turn with an
                // outstanding outcome shares the undispatched shape with
                // the terminal one, and a pairing minted ahead of it is
                // the same false verdict with better timing — the give-up
                // owes the bounded wait until the coordinator settles the
                // admission one way or the other.
                throw new RelayRetry("child Turn admitted but its"
                        + " admission never landed yet");
            }
            RuntimeBindingRecord binding = evidence == null ? null : evidence.binding();
            if ((childTurn != null && childTurn.dispatched())
                    || binding != null) {
                // Dispatch evidence of one honest kind or the other: the
                // proven G3 pair, or the historical binding row — the
                // reset mark cannot disprove what it proves (G3 withdraws
                // the mark after a lost reply, and a terminal status never
                // upgrades that reset to proof of non-admission, R25).
                // The chain replays dispatch first (intent allows exactly
                // that successor), then the attach — from the binding's
                // own identity, warmth never required to rebuild a record.
                if (binding == null) {
                    throw new RelayRetry("child provably dispatched, yet"
                            + " its binding's own dispatch is not an honest"
                            + " chain");
                }
                Map<String, Object> dispatch = new LinkedHashMap<>();
                dispatch.put("operationId", UUID.randomUUID().toString());
                dispatch.put("kind", "dispatch_started");
                dispatch.put("childRunId", row.childRunId());
                dispatch.put("dispatchId", row.creationKey());
                dispatch.put("runtimeBindingId", binding.getBindingId());
                dispatch.put("generation",
                        Long.toString(binding.getGeneration()));
                harness.runChildOperation(row.tenantId(),
                        row.parentSessionId(), dispatch);
                attachReplay(row, child);
                return true;
            }
            // Record truth: truly nothing ever dispatched — the
            // `creation_failed` pairing is the lawful verdict here.
            return false;
        }
        if ("dispatch_started".equals(execution)) {
            // Just the ack was lost: a replay of attach is the same
            // command, owning the same truth the record confirms now.
            attachReplay(row, child);
            return true;
        }
        // running_attached or past it: the record confirms alone.
        return true;
    }

    private ChildDispatchEvidence dispatchEvidence(RelayRow row, String child, boolean historical) {
        return ChildDispatchEvidence.read(relayStore, broker, row.tenantId(), row.parentSessionId(),
                row.childRunId(), row.creationKey(), child, historical);
    }

    private void attachReplay(RelayRow row, String child) {
        Map<String, Object> attach = new LinkedHashMap<>();
        attach.put("operationId", UUID.randomUUID().toString());
        attach.put("kind", "attach");
        attach.put("childRunId", row.childRunId());
        attach.put("childSessionId", child);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                attach);
    }

    private JsonNode readJson(String content, String label) {
        if (content == null) {
            throw new RelayRetry(label + " is not readable yet");
        }
        try {
            return mapper.readTree(content);
        } catch (Exception error) {
            throw new IllegalStateException(label + " is unreadable", error);
        }
    }

    private static final class RelayRetry extends RuntimeException {
        RelayRetry(String message) {
            super(message);
        }
    }
}
