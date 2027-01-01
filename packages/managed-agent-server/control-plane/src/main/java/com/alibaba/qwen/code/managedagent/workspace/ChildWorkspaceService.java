package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.Row;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.session.LeaseRenewalRunner;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import jakarta.annotation.PreDestroy;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.APPLIED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.APPLYING;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.BLOCKED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.CONFLICTED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.DISCARD;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.DISCARDED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.DISCARDING;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.DISCARD_PINNED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.FAILED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.MERGE;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.MERGED;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.MERGING;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.PREPARING;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.READY;
import static com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore.columns;

/**
 * The child Workspace of the isolation slice (#13753 I1): prepares a Git
 * linked worktree inside the parent's storage from a snapshot of the
 * parent's working tree, and finishes it by a three-way merge back into
 * that tree or by a discard. Each step runs under a claim of the row and
 * a maintenance hold on the storage lease, reconciles from the row and
 * the disk, and commits by compare-and-set, so a restart, a second worker
 * or an expired claim re-runs the same idempotent steps. Callers drive
 * the steps synchronously; the scan resumes whatever they left. See
 * docs/design/2026-10-09-managed-child-workspace.md.
 */
@Service
public class ChildWorkspaceService {
    private static final Logger LOG = LoggerFactory.getLogger(ChildWorkspaceService.class);
    private static final int SCAN_LIMIT = 20;
    /** A claim's life between renewals; a running step renews it every third of it. */
    static final long LEASE_MS = 120_000;
    static final int MAX_ATTEMPTS = 16;
    /** The storage is held by a tool turn: look again soon, at no cost. */
    static final long BUSY_DELAY_MS = 1_000;
    /** A finish waits for the bound child Session to close: look again, at no cost. */
    static final long CHILD_CLOSE_DELAY_MS = 5_000;
    private static final long MAX_BACKOFF_MS = 60_000;
    private static final int MAX_STEPS = 8;
    /** How long past its claim a resumable step's hold waits on a host that runs no steps. */
    static final long RESUMABLE_GRACE_MS = 2 * LEASE_MS;
    /** A scan drives no new row after this long; the rest wait for the next tick. */
    static final long SCAN_BUDGET_MS = LEASE_MS / 2;
    static final int MAX_CONFLICT_PATH_CHARS = 16_384;
    static final int MAX_CONFLICT_PATHS_BYTES = 4 * 1024 * 1024;

    private final SessionQueryStore sessions;
    private final ChildWorkspaceStore store;
    private final WorkspaceExecutionStore leases;
    private final RuntimeWarmer warmer;
    private final Supplier<Long> clock;
    private final LeaseRenewalRunner runner;
    private final String owner;
    private final long renewMillis;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    @Autowired
    public ChildWorkspaceService(SessionQueryStore sessions, ChildWorkspaceStore store,
            WorkspaceExecutionStore leases, RuntimeWarmer warmer) {
        this(sessions, store, leases, warmer, System::currentTimeMillis,
                "child-workspace-" + UUID.randomUUID(), LEASE_MS / 3);
    }

    ChildWorkspaceService(SessionQueryStore sessions, ChildWorkspaceStore store,
            WorkspaceExecutionStore leases, RuntimeWarmer warmer, Supplier<Long> clock, String owner,
            long renewMillis) {
        this.sessions = sessions;
        this.store = store;
        this.leases = leases;
        this.warmer = warmer;
        this.clock = clock;
        this.runner = new LeaseRenewalRunner(owner, "child-workspace-renewal");
        this.owner = this.runner.owner();
        this.renewMillis = renewMillis;
    }

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    /**
     * Prepares the child Workspace of one child run from the parent's
     * current binding, or answers the row an earlier call admitted. The
     * answer is the row after the steps this call could drive: ready,
     * still preparing (parked for the scan), or failed with its reason.
     */
    public Row prepare(String tenantId, String parentSessionId, String childRunId) {
        if (warmer.childWorkspaces() == null) {
            throw new ManagedAgentException(409, "child_workspace_unsupported",
                    "This host cannot create a child Workspace.");
        }
        SessionRecord parent = sessions.requireSession(tenantId, parentSessionId);
        if (parent.workspace() == null || !"ACTIVE".equals(parent.status())) {
            throw new ManagedAgentException(409, "child_parent_unavailable",
                    "The parent Session cannot admit a child.");
        }
        return drive(store.admit(tenantId, parentSessionId, childRunId, parent.workspace(),
                ChildWorkspaceStore.WORKTREE, clock.get()));
    }

    /**
     * Admits the preparation of one child run's Workspace without running
     * any of it: the scan drives the Git steps (#13753 I2), so a caller on
     * a shared worker thread never waits on Git. Answers the row as it
     * stands. The mode is the run's: a `worktree` merges back, a
     * `snapshot` is a read-only copy that is always discarded (#13753 I3).
     */
    public Row request(String tenantId, String parentSessionId, String childRunId,
            String workspaceMode) {
        if (warmer.childWorkspaces() == null) {
            throw new ManagedAgentException(409, "child_workspace_unsupported",
                    "This host cannot create a child Workspace.");
        }
        SessionRecord parent = sessions.requireSession(tenantId, parentSessionId);
        if (parent.workspace() == null || !"ACTIVE".equals(parent.status())) {
            throw new ManagedAgentException(409, "child_parent_unavailable",
                    "The parent Session cannot admit a child.");
        }
        return store.admit(tenantId, parentSessionId, childRunId, parent.workspace(), workspaceMode,
                clock.get());
    }

    /**
     * Asks a child Workspace to finish by {@code merge} or {@code discard}
     * (decision 8) and drives the steps it can. The answer is the row as
     * those steps left it; a finish the host cannot run yet stays owed.
     */
    public Row finish(String tenantId, String parentSessionId, String childRunId, String finish) {
        return drive(store.requestFinish(tenantId, parentSessionId, childRunId, finish, clock.get()));
    }

    /** Records a finish request without running it; the scan runs it (#13753 I2). */
    public Row requestFinish(String tenantId, String parentSessionId, String childRunId, String finish) {
        return store.requestFinish(tenantId, parentSessionId, childRunId, finish, clock.get());
    }

    public Row find(String tenantId, String parentSessionId, String childRunId) {
        return store.find(tenantId, parentSessionId, childRunId);
    }

    /** Whether this host runs the steps; elsewhere a row waits for a host that does. */
    public boolean capable() {
        return warmer.childWorkspaces() != null;
    }

    @Scheduled(scheduler = "childWorkspaceScheduler", fixedDelayString =
            "${qwen.managed-agent.child-workspace.scan-delay:2s}")
    public void scan() {
        // A maintenance claim expiry cannot prove that its Git process stopped.
        // Physical holds are released only by the original generation's step.
        boolean capable = warmer.childWorkspaces() != null;
        if (!capable) {
            return;
        }
        long started = clock.get();
        for (Row row : store.findDue(SCAN_LIMIT)) {
            if (clock.get() - started >= SCAN_BUDGET_MS) {
                break;
            }
            try {
                drive(row);
            } catch (RuntimeException error) {
                LOG.warn("child workspace step failed tenant={} parent={} run={} failure={}",
                        row.tenantId(), row.parentSessionId(), row.childRunId(), error.getMessage(), error);
            }
        }
    }

    static boolean owes(Row row) {
        return switch (row.state()) {
            case PREPARING, MERGING, APPLYING, APPLIED, DISCARDING -> true;
            case READY -> row.finishRequest() != null;
            case CONFLICTED, BLOCKED, FAILED -> isDiscard(row.finishRequest());
            default -> false;
        };
    }

    /** Whether a recorded finish is a discard — asked plainly, or recorded as
     * the pin-keeping form of a discard that replaced an unstarted merge. The
     * predicate only classifies: a compare-and-set matches the request's own
     * text, so the value is never rewritten. */
    private static boolean isDiscard(String finish) {
        return DISCARD.equals(finish) || DISCARD_PINNED.equals(finish);
    }

    Row drive(Row row) {
        ChildWorkspaceProvider provider = warmer.childWorkspaces();
        Row current = row;
        for (int step = 0; provider != null && step < MAX_STEPS; step++) {
            if (!owes(current) || !current.due()) {
                break;
            }
            Row claimed = store.claim(current, owner, clock.get(), LEASE_MS);
            if (claimed == null) {
                break;
            }
            try {
                if (owes(claimed)) {
                    step(provider, claimed);
                }
            } catch (ChildWorkspaceException error) {
                failed(claimed, error);
            } catch (RuntimeBrokerException error) {
                if ("workspace_busy".equals(error.getCode())) {
                    store.retry(claimed, owner, false, BUSY_DELAY_MS,
                            error.getMessage(), clock.get());
                } else {
                    retry(claimed, error.getCode(), error.getMessage());
                }
            } catch (ManagedAgentException error) {
                retry(claimed, error.getCode(), error.getMessage());
            } catch (RuntimeException error) {
                // Unforeseen faults count too, so they end blocked instead
                // of retrying on every scan.
                retry(claimed, "child_workspace_error", String.valueOf(error.getMessage()));
                LOG.warn("child workspace step failed tenant={} parent={} run={}", claimed.tenantId(),
                        claimed.parentSessionId(), claimed.childRunId(), error);
            } finally {
                store.release(claimed, owner, clock.get());
            }
            current = store.find(row.tenantId(), row.parentSessionId(), row.childRunId());
        }
        return current;
    }

    private void step(ChildWorkspaceProvider provider, Row claimed) {
        switch (claimed.state()) {
            case PREPARING -> {
                if (isDiscard(claimed.finishRequest())) {
                    advance(claimed, DISCARDING, columns());
                } else {
                    prepareStep(provider, claimed);
                }
            }
            case READY -> startFinish(claimed);
            case MERGING -> mergeStep(provider, claimed);
            case APPLYING -> applyStep(provider, claimed);
            case APPLIED -> appliedStep(provider, claimed);
            case DISCARDING -> discardStep(provider, claimed);
            case CONFLICTED, BLOCKED, FAILED -> advance(claimed, DISCARDING, columns());
            default -> throw new IllegalStateException("A " + claimed.state() + " child Workspace owes no step");
        }
    }

    /**
     * Leaves ready for the requested finish, once no child Session bound
     * to the run is still open: a finish never removes a directory under a
     * running Session (#13753 I2). Until then the row looks again later,
     * at no cost.
     */
    private void startFinish(Row claimed) {
        if (!store.childSessionsClosed(claimed)) {
            store.retry(claimed, owner, false, CHILD_CLOSE_DELAY_MS,
                    "The child Session bound to this Workspace is not closed.", clock.get());
            return;
        }
        // A discard that replaced the merge since the claim, or a claim
        // that moved on, fails the compare-and-set: the row is read again.
        // A snapshot never merges (#13753 I3): this store records a merge
        // asked of one as a discard, but a relay from before snapshots
        // records the merge itself, so a snapshot's merge runs as a discard.
        String finish = claimed.finishRequest();
        store.startFinish(claimed, owner, MERGE.equals(finish) && !claimed.snapshot() ? MERGING : DISCARDING,
                finish, clock.get());
    }

    private void prepareStep(ChildWorkspaceProvider provider, Row claimed) {
        ChildWorktreeOperations git = provider.git();
        held(provider, claimed, root -> {
            String base = claimed.baseCommit();
            String childCwd = claimed.childCwdRelative();
            ChildWorktreeOperations.Repository repository;
            if (base == null) {
                ChildWorktreeOperations.Layout layout = git.layout(root, claimed.parentCwdRelative());
                childCwd = childCwd(claimed.childWorkspaceId(), layout.offset());
                repository = git.open(root, layout.repositoryRelative());
                base = git.base(root, repository, claimed.childWorkspaceId());
                if (!git.hasDirectory(root, repository, base, layout.offset())) {
                    throw new ChildWorkspaceException(ChildWorkspaceException.LAYOUT, false,
                            "The parent's working directory holds nothing the snapshot carries");
                }
                advance(claimed, PREPARING, columns("repository_relative", layout.repositoryRelative(),
                        "child_cwd_relative", childCwd, "base_commit", base));
            } else {
                repository = git.open(root, claimed.repositoryRelative());
            }
            git.create(root, repository, claimed.childWorkspaceId(), base);
            Path directory = root.resolve(childCwd).normalize();
            if (!directory.startsWith(root) || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) {
                throw ChildWorkspaceException.diverged("The child's working directory is missing");
            }
            return null;
        });
        advance(claimed, READY, columns());
    }

    /**
     * The child's working directory, held to the rule every Session
     * directory meets: the reserved prefix can push a deep parent
     * directory past its 1024 code points, and that is a layout refusal.
     */
    static String childCwd(String childWorkspaceId, String offset) {
        String cwd = ChildWorktreeOperations.childCwd(childWorkspaceId, offset);
        try {
            if (!WorkspaceRelativePath.normalize(cwd).equals(cwd)) {
                throw new ChildWorkspaceException(ChildWorkspaceException.LAYOUT, false,
                        "The child's working directory is not in normal form");
            }
        } catch (WorkspaceException error) {
            throw new ChildWorkspaceException(ChildWorkspaceException.LAYOUT, false,
                    "The child's working directory is not a valid Session directory");
        }
        return cwd;
    }

    private void mergeStep(ChildWorkspaceProvider provider, Row claimed) {
        ChildWorktreeOperations git = provider.git();
        String id = claimed.childWorkspaceId();
        held(provider, claimed, root -> {
            ChildWorktreeOperations.Repository repository = git.open(root, claimed.repositoryRelative());
            String result = claimed.resultCommit();
            if (result == null) {
                result = pinResult(git, root, repository, claimed);
                advance(claimed, MERGING, columns("result_commit", result));
            }
            ChildWorktreeOperations.Merge merge = git.merge(root, repository, claimed.baseCommit(), result);
            if (merge.clean()) {
                advance(claimed, APPLYING, columns("parent_tree", merge.parentTree(),
                        "merged_tree", merge.mergedTree()));
                // The write follows under the same hold: a tool turn waiting
                // for the storage must not change the parent's tree between
                // the merge and its write.
                land(git, root, repository, find(claimed));
                return null;
            }
            // The child's result stays pinned: a conflict never loses work.
            git.discard(root, claimed.repositoryRelative(), id, true);
            List<String> conflicts = boundConflictPaths(merge.conflicts());
            advance(claimed, CONFLICTED, columns("parent_tree", merge.parentTree(),
                    "outcome_code", "conflicted", "conflict_paths", conflicts));
            return null;
        });
    }

    static List<String> boundConflictPaths(List<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return List.of();
        }
        List<String> bounded = new ArrayList<>(Math.min(raw.size(), ChildWorktreeOperations.MAX_CONFLICT_PATHS));
        int bytes = 2; // []
        for (String path : raw) {
            if (bounded.size() >= ChildWorktreeOperations.MAX_CONFLICT_PATHS) {
                break;
            }
            if (path == null) {
                continue;
            }
            String trimmed = truncatePath(path, MAX_CONFLICT_PATH_CHARS);
            int entryBytes = jsonStringUtf8Bytes(trimmed) + (bounded.isEmpty() ? 0 : 1);
            if (bytes + entryBytes > MAX_CONFLICT_PATHS_BYTES) {
                break;
            }
            bounded.add(trimmed);
            bytes += entryBytes;
        }
        return List.copyOf(bounded);
    }

    private static String truncatePath(String path, int maxChars) {
        if (path.length() <= maxChars) {
            return path;
        }
        int end = maxChars;
        if (end > 0 && Character.isHighSurrogate(path.charAt(end - 1))) {
            end--;
        }
        return path.substring(0, end);
    }

    private static int jsonStringUtf8Bytes(String text) {
        int bytes = 2;
        for (int index = 0; index < text.length(); index++) {
            char ch = text.charAt(index);
            if (ch == '"' || ch == '\\' || ch == '\b' || ch == '\f'
                    || ch == '\n' || ch == '\r' || ch == '\t') {
                bytes += 2;
            } else if (ch < 0x20) {
                bytes += 6;
            } else if (ch < 0x80) {
                bytes += 1;
            } else if (ch < 0x800) {
                bytes += 2;
            } else if (Character.isHighSurrogate(ch)
                    && index + 1 < text.length()
                    && Character.isLowSurrogate(text.charAt(index + 1))) {
                index++;
                bytes += 4;
            } else {
                bytes += 3;
            }
        }
        return bytes;
    }

    private void applyStep(ChildWorkspaceProvider provider, Row claimed) {
        ChildWorktreeOperations git = provider.git();
        held(provider, claimed, root -> {
            land(git, root, git.open(root, claimed.repositoryRelative()), claimed);
            return null;
        });
    }

    /**
     * Resumes a merge that already landed: its write is done, so the
     * parent's tree is not judged again (the storage was free since, and a
     * later edit there is the parent's own). Only the worktree and both
     * pins remain to remove.
     */
    private void appliedStep(ChildWorkspaceProvider provider, Row claimed) {
        ChildWorktreeOperations git = provider.git();
        held(provider, claimed, root -> {
            settle(git, root, claimed);
            return null;
        });
    }

    /**
     * Writes the recorded merge into the parent's tree and records, under
     * the same hold, that it landed, then removes the worktree and both
     * pins.
     */
    private void land(ChildWorktreeOperations git, Path root, ChildWorktreeOperations.Repository repository, Row applying) {
        git.apply(root, repository, applying.parentTree(), applying.mergedTree());
        advance(applying, APPLIED, columns());
        settle(git, root, find(applying));
    }

    private void settle(ChildWorktreeOperations git, Path root, Row applied) {
        git.discard(root, applied.repositoryRelative(), applied.childWorkspaceId(), false);
        advance(applied, MERGED, columns("outcome_code", "merged"));
    }

    /**
     * The child's result, taken and pinned under `result` — the layout the
     * receipt's `resultRef` and the operator's
     * refs/qwen/child-workspaces/&lt;id&gt;/result both name. The caller
     * keeps the repository it opened: a merge goes on to use it.
     */
    private static String pinResult(ChildWorktreeOperations git, Path root,
            ChildWorktreeOperations.Repository repository, Row claimed) {
        String result = git.result(root, repository, claimed.childWorkspaceId(),
                claimed.baseCommit());
        git.pin(root, repository, claimed.childWorkspaceId(), "result", result);
        return result;
    }

    private void discardStep(ChildWorkspaceProvider provider, Row claimed) {
        // A merge that landed and then ended blocked keeps no result pin:
        // its work is in the parent's tree.
        boolean merged = "merged".equals(claimed.outcomeCode());
        AtomicReference<String> pinFailure = new AtomicReference<>();
        held(provider, claimed, root -> {
            ChildWorktreeOperations git = provider.git();
            String result = claimed.resultCommit();
            if (result == null && !merged && DISCARD_PINNED.equals(claimed.finishRequest())) {
                // The discard replaced the merge of a child that completed:
                // its result is pinned first, as a conflict's is, so the
                // work is kept although it does not land. The pin never
                // holds the discard back: a result that cannot be taken (a
                // worktree or repository that is gone, broken or unsafe, or
                // a failure that outlasts the retries) leaves an ordinary
                // discard, which is what the discard was before the pin.
                try {
                    ChildWorktreeOperations.Repository repository = git.open(root, claimed.repositoryRelative());
                    result = pinResult(git, root, repository, claimed);
                } catch (ChildWorkspaceException error) {
                    if (error.retryable() && claimed.attempts() + 1 < MAX_ATTEMPTS) {
                        throw error;
                    }
                    LOG.warn("child workspace discard goes on without the result pin"
                                    + " tenant={} parent={} run={} code={} failure={}",
                            claimed.tenantId(), claimed.parentSessionId(),
                            claimed.childRunId(), error.code(), error.getMessage(), error);
                    pinFailure.set(error.getMessage());
                    result = null;
                }
                if (result != null) {
                    advance(claimed, DISCARDING, columns("result_commit", result));
                }
            }
            git.discard(root, claimed.repositoryRelative(), claimed.childWorkspaceId(),
                    result != null && !merged);
            return null;
        });
        Map<String, Object> discarded = columns("outcome_code",
                claimed.outcomeCode() == null ? "discarded" : claimed.outcomeCode());
        if (pinFailure.get() != null) {
            // The row itself records that a pin was owed and could not be
            // written: on a non-retryable failure nothing else names the loss.
            discarded.put("last_error", StringUtils.truncate(pinFailure.get(), 1024));
        }
        advance(claimed, DISCARDED, discarded);
    }

    private Row find(Row row) {
        return store.find(row.tenantId(), row.parentSessionId(), row.childRunId());
    }

    /**
     * Runs one physical step under the maintenance hold of decision 10,
     * renewing the claim while it runs, so a slow Git command never lets a
     * second worker take a step that is still going. The hold is the
     * storage's, so the binding names the storage root.
     */
    private <T> T held(ChildWorkspaceProvider provider, Row claimed, Function<Path, T> work) {
        AtomicBoolean live = new AtomicBoolean(true);
        AtomicLong renewed = new AtomicLong(clock.get());
        ScheduledFuture<?> renewal = runner.scheduleWithFixedDelay(() -> {
            try {
                if (store.renew(claimed, owner, LEASE_MS, clock.get())) {
                    renewed.set(clock.get());
                } else {
                    live.set(false);
                }
            } catch (RuntimeException error) {
                // A claim that could not be renewed for most of its life
                // may already belong to another worker.
                if (clock.get() - renewed.get() >= LEASE_MS - renewMillis) {
                    live.set(false);
                }
                LOG.warn("child workspace claim renewal failed run={}", claimed.childRunId(), error);
            }
        }, renewMillis);
        try {
            ContextBinding storage = new ContextBinding(claimed.tenantId(), claimed.workspaceId(),
                    claimed.workspaceGeneration(), claimed.storageId(), ".",
                    WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            Path root = provider.storageRoot(storage);
            String execution = leases.holdForMaintenance(storage, claimed.childWorkspaceId(), claimed.claimGeneration());
            boolean stopped = true;
            try {
                return tracer.spanBuilder("managed_agent.child_workspace.git").root()
                        .attribute("managed_agent.tenant_id", claimed.tenantId())
                        .attribute("session.id", claimed.parentSessionId())
                        .attribute("managed_agent.child_run_id", claimed.childRunId())
                        .attribute("managed_agent.child_workspace_state", claimed.state())
                        .attribute("managed_agent.attempt", claimed.attempts() + 1L)
                        .call(span -> provider.git().runWhileLive(live::get, () -> work.apply(root)));
            } catch (ChildWorkspaceException error) {
                stopped = !ChildWorkspaceException.STOP_UNVERIFIED.equals(error.code());
                throw error;
            } finally {
                if (stopped) {
                    leases.releaseMaintenance(storage, claimed.childWorkspaceId(), claimed.claimGeneration(), execution);
                }
            }
        } finally {
            renewal.cancel(false);
        }
    }

    private void advance(Row claimed, String toState, Map<String, Object> columns) {
        if (!store.transition(claimed, owner, toState, columns, clock.get())) {
            throw new ManagedAgentException(409, "child_workspace_claim_lost",
                    "The child Workspace moved on under another claim.");
        }
    }

    /**
     * A terminal failure ends the row: {@code failed} while nothing was
     * created (a preparation whose base was never recorded), {@code
     * blocked} after. A retryable one parks the row with backoff. The row
     * is judged as it stands now, since a step may have moved it on before
     * failing.
     */
    private void failed(Row claimed, ChildWorkspaceException error) {
        if (error.retryable()) {
            retry(claimed, error.code(), error.getMessage());
            return;
        }
        Row latest = stillClaimed(claimed);
        if (latest == null) {
            return;
        }
        end(latest, PREPARING.equals(latest.state()) && latest.baseCommit() == null ? FAILED : BLOCKED,
                error.code(), error.getMessage());
    }

    private void retry(Row claimed, String code, String message) {
        Row latest = stillClaimed(claimed);
        if (latest == null) {
            return;
        }
        if (latest.attempts() + 1 >= MAX_ATTEMPTS) {
            end(latest, BLOCKED, code, message);
            return;
        }
        long backoff = Math.min(MAX_BACKOFF_MS, 1_000L << Math.min(latest.attempts(), 6));
        store.retry(latest, owner, true, backoff, StringUtils.truncate(message, 1024), clock.get());
    }

    /**
     * Ends the row. A discard that cannot finish clears the discard
     * request with it: {@code blocked} must not lead straight back into
     * the discard that just failed, so only a new request retries it. A
     * merge that already landed keeps {@code merged} as its outcome, and
     * one that already ended keeps its outcome too (#13753 I2: a result's
     * receipt reports it, and a replayed commit must read the same), with
     * the cleanup's failure as the last error.
     */
    private void end(Row latest, String state, String code, String message) {
        boolean landed = APPLIED.equals(latest.state()) || "merged".equals(latest.outcomeCode());
        String outcome = landed ? "merged" : latest.outcomeCode() != null ? latest.outcomeCode() : code;
        Map<String, Object> columns = columns("outcome_code", outcome,
                "last_error", StringUtils.truncate(message, 1024));
        if (DISCARDING.equals(latest.state())) {
            columns.put("finish_request", null);
        }
        store.transition(latest, owner, state, columns, clock.get());
    }

    /** The row as it stands, while this worker's claim still holds it. */
    private Row stillClaimed(Row claimed) {
        Row latest = store.find(claimed.tenantId(), claimed.parentSessionId(), claimed.childRunId());
        return latest != null && latest.claimGeneration() == claimed.claimGeneration()
                && owner.equals(latest.claimedBy()) ? latest : null;
    }
}
