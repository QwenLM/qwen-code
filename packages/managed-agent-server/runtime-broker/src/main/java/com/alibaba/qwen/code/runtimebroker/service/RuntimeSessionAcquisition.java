package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

final class RuntimeSessionAcquisition {
    private RuntimeSessionAcquisition() {
    }

    static CompletionStage<SessionContext> acquireNewSession(
            RuntimeSession session, RuntimeProvisionRequest request, RuntimeBindingRecord pinned,
            String mountClaimId, RuntimeMountOperations mounts, AtomicBoolean freshlyAcquired,
            RuntimeBindingProvisioning bindingProvisioning,
            RuntimeBindingRegistry bindingRegistry, RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository, RuntimeTransport transport,
            RuntimeExecutionRecovery executionRecovery, Clock clock) {
        CompletionStage<BindingContext> selected = RuntimeBrokerSupport.selectBinding(
                bindingProvisioning, bindingRegistry, request, pinned);
        return selected.thenCompose(binding -> {
            bindingRegistry.checkDeployment();
            if (pinned != null && !pinned.sameIdentity(binding.record())) {
                throw conflict("runtime_binding_changed", "The selected Runtime generation changed");
            }
            RuntimeSessionRecord candidate = new RuntimeSessionRecord(
                    session, binding.record().getBindingId(),
                    binding.record().getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0,
                    clock.instant());
            RuntimeSessionRecord stored;
            try {
                stored = bindingRepository.admitSession(sessionRepository, candidate);
            } catch (IllegalArgumentException exception) {
                throw conflict("runtime_session_conflict",
                        "runtimeSessionId belongs to another Session",
                        exception);
            }
            if (!stored.sameIdentity(candidate)) {
                throw conflict("runtime_session_conflict",
                        "runtimeSessionId belongs to another Session");
            }
            SessionContext context = new SessionContext(session,
                    binding.record(), binding.lease());
            if (stored.getState() == RuntimeSessionRecord.State.READY) {
                return executionRecovery.scanExecutions(context, stored, null);
            }
            if (stored.getState() != RuntimeSessionRecord.State.ACQUIRING) {
                throw conflict("runtime_session_not_acquirable",
                        "Runtime Session is not acquirable");
            }
            return mounts.run(context, Mode.INITIAL, mountClaimId, op -> {
                RuntimeSessionRecord expected = stored.withMountOperation(op.id());
                return mapFailure(safeStage(() -> bindingRegistry.handoffDeployment(
                        () -> transport.acquire(binding.lease(), expected.getSession()))),
                        "runtime_session_acquire_failed",
                        "Runtime Session acquisition failed")
                        .handle((ignored, error) -> {
                            if (error != null) {
                                throw new CompletionException(unwrap(error));
                            }
                            RuntimeSessionRecord ready = sessionRepository.compareAndSet(expected,
                                    expected.withState(RuntimeSessionRecord.State.READY, clock.instant()));
                            if (ready == null) {
                                RuntimeSessionRecord current = sessionRepository.findById(
                                        session.getScope(), session.getRuntimeSessionId());
                                if (current == null
                                        || !current.sameIdentity(candidate)
                                        || current.getState() != RuntimeSessionRecord.State.READY) {
                                    throw conflict("runtime_session_state_conflict",
                                            "Runtime Session changed while it was being acquired");
                                }
                            }
                            freshlyAcquired.set(true);
                            return context;
                        });
            });
        });
    }
}
