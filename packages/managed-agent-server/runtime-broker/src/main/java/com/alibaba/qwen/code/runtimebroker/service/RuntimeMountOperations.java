package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BiFunction;
import java.util.function.Function;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

final class RuntimeMountOperations {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeMountOperations.class);

    private final RuntimeMountOperation.Store store;
    private final ScheduledExecutorService scheduler;
    private final Duration lease;
    private final RuntimeBindingRegistry registry;

    RuntimeMountOperations(RuntimeSessionRepository sessions, ScheduledExecutorService scheduler, Duration lease,
            RuntimeBindingRegistry registry) {
        this.registry = registry;
        this.store = sessions.mountOperations();
        this.scheduler = scheduler;
        this.lease = lease.compareTo(Duration.ofSeconds(30)) < 0 ? Duration.ofSeconds(30) : lease;
    }

    void verify(RuntimeMountOperation operation) {
        store.renew(operation, lease);
    }

    <T> CompletionStage<T> run(SessionContext context, Mode mode, String claim,
            Function<RuntimeMountOperation, CompletionStage<T>> work) {
        return safeStage(() -> {
            var op = store.begin(context.session(), context.binding().getBindingId(),
                    context.binding().getGeneration(), mode, claim, lease);
            long period = lease.toMillis() / 3;
            ScheduledFuture<?> renewal;
            try {
                renewal = scheduler.scheduleWithFixedDelay(() -> renewInBackground(op), period, period, TimeUnit.MILLISECONDS);
            } catch (RuntimeException error) {
                store.finish(op, false);
                throw error;
            }
            return safeStage(() -> {
                var evidence = mode == Mode.ACQUIRE ? registry.deploymentEvidence() : null;
                return evidence == null ? work.apply(op) : evidence.handoff(() -> work.apply(op));
            }).whenComplete((result, error) -> {
                renewal.cancel(false);
                store.finish(op, mode == Mode.PARK && Boolean.TRUE.equals(result));
            });
        });
    }

    /**
     * A recovery-blocked turn may have handed the mount back (#13800); the
     * Session that acquires this identity again needs it held, or every
     * tool and recovery control would answer workspace_busy. The claim is
     * holder-conditioned, so a mount still held is left as it is and one a
     * rival took answers the retryable busy refusal.
     *
     * <p>A saved Session recovered from the repository passes its own
     * transport hook: the Runtime may hold the recorded mount under a
     * different identity than ordinary admission would derive.
     */
    CompletionStage<RuntimeSessionRecord> reclaim(SessionContext context, RuntimeSessionRecord record,
            RuntimeLifecycleAuthority authority, String claim,
            BiFunction<RuntimeLease, RuntimeSession, CompletionStage<Void>> hook) {
        return run(context, Mode.ACQUIRE, claim, op -> hook.apply(
                context.lease(), mountSession(context, authority).withMountOperation(op.id()))
                .thenApply(ignored -> record));
    }

    private static RuntimeSession mountSession(SessionContext context, RuntimeLifecycleAuthority authority) {
        // Always derive lifecycle authority from the caller's admitted request (clearing any
        // cached context authority when authority is null) so ordinary work never enters recovery.
        return authority == null && context.session().getScope().getLifecycleAuthority() == null
                ? context.session()
                : new RuntimeSession(context.session().getHarnessSessionId(), context.session().getRuntimeSessionId(),
                        context.session().getTurnKind(), context.session().getScope().withLifecycleAuthority(authority));
    }

    private void renewInBackground(RuntimeMountOperation operation) {
        try {
            verify(operation);
        } catch (RuntimeException error) {
            if (error instanceof RuntimeBrokerException conflict
                    && "runtime_session_conflict".equals(conflict.getCode())) {
                throw conflict;
            }
            LOG.warn("Mount operation {} could not renew its lease", operation.id(), error);
        }
    }
}
