package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Row;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.session.LeaseRenewalRunner;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.annotation.Nullable;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

@Service
public class SessionWorktreeService {
    private static final long LEASE_MS = 120_000;
    private static final Set<String> SSH_PLATFORMS = Set.of("linux", "darwin");
    private final SessionWorktreeStore store;
    private final WorkspaceExecutionStore execution;
    private final ManagedAgentSettings properties;
    private final TurnExecutionStore sessions;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("session-worktree-" + UUID.randomUUID(), "session-worktree-renewal");
    private final String owner = runner.owner();
    private volatile SessionWorktreeOperations git;
    private SessionWorktreeOperations.Factory gitFactory;
    private WorktreeFiles worktreeFiles;
    private volatile SshWorkspaceService ssh;
    private volatile PlacementScheduler placement;

    @Autowired
    public void configureWorktreeFiles(WorktreeFiles files, SessionWorktreeOperations.Factory factory) {
        worktreeFiles = files;
        gitFactory = factory;
    }

    @Autowired(required = false)
    public void configureSsh(@Nullable SshWorkspaceService value) {
        ssh = value;
    }

    @Autowired(required = false)
    public void configurePlacement(@Nullable PlacementScheduler value) {
        placement = value;
    }

    public SessionWorktreeService(SessionWorktreeStore store, WorkspaceExecutionStore execution,
            ManagedAgentSettings properties, TurnExecutionStore sessions) {
        this.store = store;
        this.execution = execution;
        this.properties = properties;
        this.sessions = sessions;
    }

    public record Request(String baseRef) { }
    public record Options(boolean supported, String reason, String baseCommit, List<String> branches,
            String currentBranch) { }
    public record Inspection(Descriptor worktree, boolean canCleanup, String cleanupBlocker) { }

    public static Request parse(JsonNode value, boolean webShell) {
        String key = webShell ? "baseRef" : "base_ref";
        if (value == null) {
            return null;
        }
        if (!value.isObject() || value.size() > 1 || value.size() == 1 && !value.has(key)
                || value.has(key) && (!value.get(key).isTextual() || value.get(key).asText().isBlank())) {
            throw SessionWorktreeOperations.error("invalid_worktree", "Worktree accepts only an optional local base ref.");
        }
        return new Request(value.has(key) ? value.get(key).asText() : null);
    }

    public boolean enabled() {
        return localEnabled() || sshEnabled();
    }

    private boolean localEnabled() {
        var broker = properties.getRuntimeBroker();
        return broker.isSessionWorktreesEnabled() && broker.isEnabled() && broker.isDurableLocalProcess()
                && RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner())
                && "session".equals(broker.getBoundSessionIsolationClass())
                && StandardCharsets.UTF_8.name().equalsIgnoreCase(System.getProperty("sun.jnu.encoding", ""))
                && !System.getProperty("os.name", "").toLowerCase(Locale.ROOT).startsWith("windows");
    }

    private boolean sshEnabled() {
        var broker = properties.getRuntimeBroker();
        return broker.isSessionWorktreesEnabled() && broker.isEnabled()
                && "session".equals(broker.getBoundSessionIsolationClass())
                && broker.getSsh().isEnabled() && broker.getSsh().hasRemoteRuntime()
                && (RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner())
                || RuntimeProviderKinds.SSH_PROCESS.equals(broker.getProvisioner()))
                && ssh != null && ssh.configured();
    }

    private SshSessionWorktreeOperations sshWorktrees() {
        SshWorkspaceService service = ssh;
        if (service == null || !service.configured()) {
            throw SessionWorktreeOperations.error("worktree_unsupported",
                    "Remote SSH worktrees require a configured SSH Runtime.");
        }
        return new SshSessionWorktreeOperations(service);
    }

    public Options options(String tenant, String actor, WorkspaceSelection selection, String baseRef) {
        store.authorizeOptions(tenant, actor, selection.workspaceId());
        if (!enabled()) {
            return new Options(false, "worktree_unsupported", null, List.of(), null);
        }
        String currentBranch = null;
        try {
            var source = store.source(tenant, actor, selection);
            if (source.isSsh()) {
                if (!sshEnabled() || !SSH_PLATFORMS.contains(source.sshPlatform())) {
                    return new Options(false, "worktree_unsupported", null, List.of(), null);
                }
                var remote = sshWorktrees();
                currentBranch = remote.currentBranch(source.resolved().binding());
                var located = remote.source(source.resolved().binding(), baseRef);
                return new Options(true, null, located.commit(), located.branches(), currentBranch);
            }
            if (!localEnabled()) {
                return new Options(false, "worktree_unsupported", null, List.of(), null);
            }
            currentBranch = git().currentBranch(source.root(), source.resolved().binding().getCwdRelative());
            var located = git().source(source.root(), source.resolved().binding().getCwdRelative(), baseRef);
            return new Options(true, null, located.commit(), located.branches(), currentBranch);
        } catch (RuntimeException exception) {
            return new Options(false, code(exception), null, List.of(), currentBranch);
        }
    }

    public Plan preflight(String tenant, String actor, WorkspaceSelection selection, Request request) {
        if (!enabled()) {
            throw SessionWorktreeOperations.error("worktree_unsupported", "Session worktrees require a supported local Runtime.");
        }
        WorkspaceSelection effective = selection;
        String poolWorkspaceId = null;
        String placementNodeId = null;
        int placementMaxSessions = 0;
        int placementMaxTurns = 0;
        boolean mirrorSyncEnabled = false;
        if (placement != null && selection != null) {
            var placed = placement.placeForWorktree(tenant, actor, selection, request.baseRef());
            effective = placed.selection();
            poolWorkspaceId = placed.poolWorkspaceId();
            placementNodeId = placed.nodeId();
            placementMaxSessions = placed.maxSessions();
            placementMaxTurns = placed.maxTurns();
            mirrorSyncEnabled = placed.mirrorSyncEnabled();
        }
        var source = store.source(tenant, actor, effective);
        try {
            var binding = source.resolved().binding();
            SessionWorktreeOperations.Source located;
            String rootIdentity;
            if (source.isSsh()) {
                if (!sshEnabled() || !SSH_PLATFORMS.contains(source.sshPlatform())) {
                    throw SessionWorktreeOperations.error("worktree_unsupported",
                            "Session worktrees require a supported SSH Runtime.");
                }
                located = sshWorktrees().source(binding, request.baseRef(), mirrorSyncEnabled);
                rootIdentity = source.rootIdentity();
            } else {
                if (!localEnabled()) {
                    throw SessionWorktreeOperations.error("worktree_unsupported",
                            "Session worktrees require a supported local Runtime.");
                }
                located = git().source(source.root(), binding.getCwdRelative(), request.baseRef());
                rootIdentity = worktreeFiles.identity(source.root());
            }
            String id = UUID.randomUUID().toString().replace("-", "");
            String target = SessionWorktreeOperations.CONTAINER + "/" + id;
            String cwd = ".".equals(located.offset()) ? target : target + "/" + located.offset();
            return new Plan(tenant, binding.getWorkspaceId(), binding.getWorkspaceGeneration(), binding.getStorageId(),
                    binding.getCwdRelative(), binding.getContextConfigRef(), binding.getContextRevision(), source.root().toString(),
                    rootIdentity, located.repositoryRelative(), located.offset(), located.commonDirectory(),
                    located.commonIdentity(), request.baseRef(), located.commit(), id, target, cwd, "worktree-managed-" + id,
                    source.storageIdentity(), source.sshNodeId(), poolWorkspaceId, placementNodeId,
                    placementMaxSessions, placementMaxTurns);
        } catch (ChildWorkspaceException exception) {
            throw SessionWorktreeOperations.error("worktree_layout_unsupported", exception.getMessage());
        }
    }

    public List<Descriptor> list(String tenant, String actor, String workspace) {
        return store.list(tenant, actor, workspace);
    }

    public Inspection inspect(String tenant, String actor, String workspace, String id) {
        Row row = store.get(tenant, actor, workspace, id, false);
        Descriptor descriptor = store.describe(tenant, row.sessionId());
        String blocker = store.cleanupBlocker(row);
        if (blocker == null && "READY".equals(row.state())) {
            try {
                blocker = row.plan().isSsh()
                        ? sshWorktrees().cleanupBlocker(row.plan(), row.identityJson())
                        : git().cleanupBlocker(row.plan(), row.identityJson());
            } catch (RuntimeException exception) {
                blocker = code(exception);
            }
        }
        if (!List.of("ready", "failed").contains(descriptor.state()) && blocker == null) {
            blocker = descriptor.errorCode() == null ? "worktree_" + descriptor.state() : descriptor.errorCode();
        }
        if (!row.actor().equals(actor) && blocker == null) {
            blocker = "worktree_forbidden";
        }
        return new Inspection(descriptor, blocker == null, blocker);
    }

    public Descriptor cleanup(String tenant, String actor, String workspace, String id, String key) {
        return store.cleanup(tenant, actor, workspace, id, key).descriptor();
    }

    @Scheduled(scheduler = "sessionWorktreeScheduler", fixedDelayString = "${qwen.managed-agent.session-worktree.scan-delay:1000}")
    public void scan() {
        if ("external-workspace".equals(properties.getRuntimeBroker().getProvisioner())) {
            return;
        }
        store.resumeStopped();
        for (String[] failure : store.failedInitialSessions()) {
            sessions.failWorktreeInitialTurns(failure[0], failure[1], failure[2] == null ? "worktree_unavailable" : failure[2]);
        }
        for (Row candidate : store.due()) {
            drive(candidate);
        }
    }

    public void drive(Row candidate) {
        Row row = store.claim(candidate, owner, LEASE_MS);
        if (row == null) {
            return;
        }
        var renewal = runner.startFixedDelay(LEASE_MS / 3, () -> store.renew(row, owner, LEASE_MS), ignored -> {});
        boolean preparing = "PREPARING".equals(row.state());
        try (renewal) {
            if (preparing && !store.active(row) && row.identityJson() == null) {
                if (row.plan().isSsh()) {
                    var existing = sshWorktrees().verifyExisting(row.plan(), null);
                    if (existing.isPresent()) {
                        store.complete(row, owner, "READY", existing.get(), null);
                    } else {
                        store.complete(row, owner, "FAILED", null, "worktree_session_closed");
                    }
                } else if (Files.exists(Path.of(row.plan().root()).resolve(row.plan().worktreeRoot()),
                        LinkOption.NOFOLLOW_LINKS)) {
                    store.complete(row, owner, "READY", worktreeFiles.verify(row.plan(), null), null);
                } else {
                    store.complete(row, owner, "FAILED", null, "worktree_session_closed");
                }
                return;
            }
            String storedBlocker = preparing ? null : store.cleanupBlocker(row);
            if (storedBlocker != null) {
                store.complete(row, owner, "READY", null, storedBlocker);
                return;
            }
            var binding = SessionWorktreeStore.storageBinding(row.plan());
            String step = execution.holdForMaintenance(binding, row.operationId(), row.generation());
            String identity = null;
            boolean stopped = true;
            try {
                if (row.plan().isSsh()) {
                    var remote = sshWorktrees();
                    if (preparing) {
                        identity = remote.prepare(row.plan());
                    } else {
                        String blocker = store.cleanupBlocker(row);
                        if (blocker != null) {
                            throw SessionWorktreeOperations.error(blocker,
                                    "The Session worktree is still in use or no longer authorized.");
                        }
                        remote.cleanup(row.plan(), row.identityJson());
                    }
                } else {
                    identity = git().runWhileLive(renewal::isLive, () -> {
                        if (preparing) {
                            return git().prepare(row.plan());
                        }
                        String blocker = store.cleanupBlocker(row);
                        if (blocker != null) {
                            throw SessionWorktreeOperations.error(blocker, "The Session worktree is still in use or no longer authorized.");
                        }
                        git().cleanup(row.plan(), row.identityJson());
                        return null;
                    });
                }
            } catch (ChildWorkspaceException exception) {
                stopped = !ChildWorkspaceException.STOP_UNVERIFIED.equals(exception.code());
                throw exception;
            } finally {
                if (stopped) {
                    execution.releaseMaintenance(binding, row.operationId(), row.generation(), step);
                }
            }
            store.complete(row, owner, preparing ? "READY" : "REMOVED", identity, null);
        } catch (RuntimeException exception) {
            String code = code(exception);
            if (store.maintenanceHeld(row)) {
                code = "maintenance_stop_unverified";
            }
            if ("workspace_busy".equals(code)) {
                store.defer(row, owner, code);
            } else if (!"maintenance_stop_unverified".equals(code) && row.attempts() < 15
                    && (exception instanceof ChildWorkspaceException child && child.retryable()
                    || exception instanceof RuntimeBrokerException broker && broker.isRetryable())) {
                store.retry(row, owner, code);
            } else {
                String state = "maintenance_stop_unverified".equals(code) || "worktree_identity_conflict".equals(code)
                        ? "BLOCKED" : preparing ? "FAILED" : "READY";
                store.complete(row, owner, state, null, code);
                if (preparing) {
                    sessions.failWorktreeInitialTurns(row.tenantId(), row.sessionId(), code);
                }
            }
        }
    }

    private SessionWorktreeOperations git() {
        SessionWorktreeOperations existing = git;
        if (existing != null) {
            return existing;
        }
        synchronized (this) {
            if (git == null) {
                var broker = properties.getRuntimeBroker();
                git = gitFactory.create(broker.getChildWorkspaceGit(), broker.getChildWorkspaceGitTimeout());
            }
            return git;
        }
    }

    private static String code(RuntimeException exception) {
        if (exception instanceof ManagedAgentException managed) {
            return managed.getCode();
        }
        if (exception instanceof ChildWorkspaceException child) {
            return switch (child.code()) {
                case ChildWorkspaceException.STOP_UNVERIFIED -> "maintenance_stop_unverified";
                case ChildWorkspaceException.LAYOUT -> "worktree_layout_unsupported";
                case ChildWorkspaceException.UNSAFE_CONFIG -> "worktree_config_unsupported";
                default -> "worktree_git_failed";
            };
        }
        if (exception instanceof RuntimeBrokerException broker) {
            return broker.getCode();
        }
        return "worktree_git_unavailable";
    }

    @PreDestroy
    void stop() {
        runner.close();
        if (git != null) {
            git.close();
        }
    }
}
