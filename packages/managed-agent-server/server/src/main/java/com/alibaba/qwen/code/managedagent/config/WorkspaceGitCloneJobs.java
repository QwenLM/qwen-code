package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.JobCommands;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitClone;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import org.springframework.context.SmartLifecycle;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiPredicate;
import java.util.function.BooleanSupplier;

final class WorkspaceGitCloneJobs implements SmartLifecycle, JobCommands {
    record Grant(String tenant, String actor, String version, LocalGitCloneSupervisor supervisor,
            BooleanSupplier authorized, AtomicLong lastFailureLog) {
        Grant(String tenant, String actor, String version, LocalGitCloneSupervisor supervisor,
                BooleanSupplier authorized) {
            this(tenant, actor, version, supervisor, authorized, new AtomicLong());
        }

        boolean allows(String callerTenant, String caller) {
            try {
                return tenant.equals(callerTenant) && actor.equals(caller) && supervisor.available() && authorized.getAsBoolean();
            } catch (RuntimeException | AssertionError | LinkageError unavailable) {
                long now = System.currentTimeMillis();
                long last = lastFailureLog.get();
                if (now - last >= TimeUnit.MINUTES.toMillis(1) && lastFailureLog.compareAndSet(last, now)) {
                    LOG.log(System.Logger.Level.WARNING, "Workspace Git Clone attestation check failed.", unavailable);
                }
                return false;
            }
        }
    }

    private static final System.Logger LOG = System.getLogger(WorkspaceGitCloneJobs.class.getName());
    private final Grant grant;
    private final WorkspaceCreationStore creation;
    private final WorkspaceStorageGuard guard;
    private final WorkspaceGitCloneChannel channel;
    private final WorkspaceGitJournal journal;
    private ScheduledExecutorService scheduler;

    WorkspaceGitCloneJobs(Grant grant, WorkspaceCreationStore creation, WorkspaceStorageGuard guard,
            WorkspaceGitCloneChannel channel, WorkspaceGitJournal journal) {
        this.grant = grant;
        this.creation = creation;
        this.guard = guard;
        this.channel = channel;
        this.journal = journal;
    }

    @Override
    public Map<String, Object> handle(String tenant, String actor, Map<String, Object> request) {
        var service = new WorkspaceGitClone(creation, guard, grant::allows);
        var data = new HashMap<>(service.handle(tenant, actor, request, channel.ledger(journal)));
        data.put("v", 1);
        return Map.of("operation", request.get("operation"), "data", data);
    }

    void scan(ScheduledExecutorService owner) {
        List<WorkspaceGitJournal.Entry> page;
        try {
            page = journal.pending(32);
        } catch (RuntimeException unavailable) {
            LOG.log(System.Logger.Level.WARNING, "Workspace Git Clone queue unavailable.", unavailable);
            return;
        }
        // An attestation can outlive stop() and even a subsequent start().
        BiPredicate<String, String> allowed = (tenant, actor) -> grant.allows(tenant, actor) && !owner.isShutdown();
        var service = new WorkspaceGitClone(creation, guard, allowed);
        for (var job : page) {
            if (owner.isShutdown() || Thread.currentThread().isInterrupted()) {
                return;
            }
            try {
                if (job.cloneJob() && "queued".equals(job.state()) && allowed.test(job.tenant(), job.actor())) {
                    channel.execute(service, journal, job.tenant(), job.actor(), job.operationId());
                }
            } catch (RuntimeException unavailable) {
                LOG.log(System.Logger.Level.WARNING, "Workspace Git Clone claim or execution interrupted.", unavailable);
            }
        }
    }

    private void scanSafely(ScheduledExecutorService owner) {
        try {
            scan(owner);
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            LOG.log(System.Logger.Level.WARNING, "Workspace Git Clone scan interrupted by an unexpected failure.", unavailable);
        }
    }

    @Override
    public synchronized void start() {
        if (scheduler == null) {
            var owner = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("workspace-git-clone").factory());
            scheduler = owner;
            owner.scheduleWithFixedDelay(() -> scanSafely(owner), 1, 2, TimeUnit.SECONDS);
        }
    }

    @Override
    public synchronized void stop() {
        if (scheduler != null) {
            scheduler.shutdownNow();
            try {
                if (!scheduler.awaitTermination(5, TimeUnit.SECONDS)) {
                    LOG.log(System.Logger.Level.WARNING, "Workspace Git Clone worker did not stop in time.");
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            scheduler = null;
        }
    }

    @Override
    public synchronized boolean isRunning() {
        return scheduler != null;
    }
}
