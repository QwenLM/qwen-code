package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.PullableRun;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.PullerClaim;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;

import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

/**
 * Background Shells and Monitors on an external Worker. The Broker always pulls their output, so only the staged
 * last entry ends such a run, or the proof that the Worker process that ran it is gone.
 */
class ExternalBackgroundRuns {
    private static final Duration LAST_ENTRY_WAIT = Duration.ofSeconds(5);
    private static final long LAST_ENTRY_POLL_MILLIS = 50;

    private final ToolExecutionRepository executionRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final RuntimeTransport transport;
    private volatile boolean enabled;
    private volatile Runnable pullNow = () -> {};

    ExternalBackgroundRuns(ToolExecutionRepository executionRepository,
            RuntimeSessionRepository sessionRepository, RuntimeTransport transport) {
        this.executionRepository = executionRepository;
        this.sessionRepository = sessionRepository;
        this.transport = transport;
    }

    /** Only a Broker that pulls may admit such a run, because no other path brings its output home. */
    void enable() {
        enabled = true;
    }

    void setPullNow(Runnable pull) {
        pullNow = pull;
    }

    boolean admits(RuntimeBindingRecord binding) {
        return enabled && binding != null && binding.getLease() != null && owns(binding)
                && transport.supportsBackgroundWork(binding.getLease());
    }

    static boolean owns(RuntimeBindingRecord binding) {
        return WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest());
    }

    static boolean owns(RuntimeBindingRecord binding, ToolExecutionRecord process) {
        return process.isBackgroundProcess() && owns(binding);
    }

    /**
     * The Worker says that the process has ended. Its row ends with the last entry, so that no output stays behind;
     * the answer is the row as it is once that entry is stored, or after a short wait.
     */
    CompletionStage<ToolExecutionRecord> awaitLastEntry(ToolExecutionRecord process) {
        pullNow.run();
        CompletableFuture<ToolExecutionRecord> answer = new CompletableFuture<>();
        awaitLastEntry(process, System.nanoTime() + LAST_ENTRY_WAIT.toNanos(), answer);
        return answer;
    }

    private void awaitLastEntry(ToolExecutionRecord process, long deadline,
            CompletableFuture<ToolExecutionRecord> answer) {
        try {
            ToolExecutionRecord current = executionRepository.findByExecutionCallId(process.getExecutionCallId());
            if (current == null || current.isTerminal() || System.nanoTime() - deadline >= 0) {
                answer.complete(current == null ? process : current);
                return;
            }
            CompletableFuture.delayedExecutor(LAST_ENTRY_POLL_MILLIS, TimeUnit.MILLISECONDS)
                    .execute(() -> awaitLastEntry(process, deadline, answer));
        } catch (RuntimeException failure) {
            answer.completeExceptionally(failure);
        }
    }

    /**
     * The saved result is the whole proof on an external Worker. It may have restarted since and then no longer
     * knows the call, which must not fail the Turn that started the run.
     */
    CompletionStage<Map<String, Object>> acknowledgeStart(RuntimeBindingRecord binding,
            CompletionStage<Map<String, Object>> acknowledged) {
        return owns(binding) ? acknowledged.exceptionally(error -> Map.of("state", "settled")) : acknowledged;
    }

    /**
     * The Worker does not know the run. Once its start call has ended, that means the Worker process was replaced:
     * asks for the proof that nothing of the run is left, and gives the run up on it. Answers whether it asked.
     */
    CompletionStage<Boolean> giveUp(RuntimeStageStore stageStore, PullerClaim claim, RuntimeLease lease,
            PullableRun run, Executor executor) {
        ToolExecutionRecord start = executionRepository.findByExecutionCallId(run.executionCallId());
        RuntimeSessionRecord session = sessionRepository.findHistorical(
                run.tenantId(), run.harnessSessionId(), run.runtimeSessionId());
        // Until the start call has ended, its request may still reach the new process.
        if (start == null || !start.isTerminal() || session == null) {
            return CompletableFuture.completedFuture(false);
        }
        return safeStage(() -> transport.fence(lease, session.getSession(), start.getReference()))
                .thenApplyAsync(evidenceId -> {
                    if (evidenceId != null) {
                        stageStore.giveUpRun(claim, run.executionCallId(), evidenceId);
                    }
                    return true;
                }, executor);
    }
}
