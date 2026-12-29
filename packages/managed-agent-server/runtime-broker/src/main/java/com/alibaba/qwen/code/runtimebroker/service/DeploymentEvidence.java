package com.alibaba.qwen.code.runtimebroker.service;

import org.apache.commons.lang3.StringUtils;

import java.time.Clock;
import java.time.Instant;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;

/** Local evidence for one host-verified deployment, never a decision about a session. */
public final class DeploymentEvidence {
    public record Scope(String providerId, String poolId, String deploymentRevision,
            String policyRevision, String workloadTrust) {
        public Scope {
            if (StringUtils.isAnyBlank(providerId, poolId, deploymentRevision, policyRevision, workloadTrust)) {
                throw new IllegalArgumentException("Complete deployment scope required");
            }
        }
    }

    public record Snapshot(Scope scope, Instant validUntil, Instant revocationTrustedUntil) { }

    static final class AdmissionDenied extends RuntimeException { }

    private record State(long version, Snapshot snapshot) { }

    private final Scope deployment;
    private final Clock clock;
    private final ReentrantLock lock = new ReentrantLock();
    private final AtomicReference<State> state = new AtomicReference<>(new State(0, null));

    DeploymentEvidence(Scope deployment, Clock clock) {
        this.deployment = Objects.requireNonNull(deployment);
        this.clock = clock;
    }

    /** Host verifies issuer and subtracts skew. Strictly higher versions replace; null, equal or lower withdraw. */
    public void replace(long nextVersion, Snapshot snapshot) {
        lock.lock();
        try {
            state.updateAndGet(previous -> new State(Math.max(previous.version(), nextVersion),
                    nextVersion > previous.version() ? snapshot : null));
        } finally {
            lock.unlock();
        }
    }

    <T> T handoff(Supplier<T> send) {
        lock.lock();
        try {
            requireCurrent();
            return send.get();
        } finally {
            lock.unlock();
        }
    }

    void requireCurrent() {
        State observed = state.get();
        Snapshot snapshot = observed.snapshot();
        Instant now = clock.instant();
        if (snapshot == null || !deployment.equals(snapshot.scope())
                || snapshot.validUntil() == null || !now.isBefore(snapshot.validUntil())
                || snapshot.revocationTrustedUntil() == null || !now.isBefore(snapshot.revocationTrustedUntil())) {
            state.compareAndSet(observed, new State(observed.version(), null));
            throw RuntimeBrokerSupport.unavailable("runtime_deployment_evidence_required",
                    "Current Runtime deployment evidence is required", new AdmissionDenied());
        }
    }
}
