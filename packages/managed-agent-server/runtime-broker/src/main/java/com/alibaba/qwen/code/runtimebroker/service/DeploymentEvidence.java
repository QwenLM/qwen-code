package com.alibaba.qwen.code.runtimebroker.service;

import org.apache.commons.lang3.StringUtils;

import java.time.Clock;
import java.time.Instant;
import java.util.Objects;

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

    private final Scope deployment;
    private final Clock clock;
    private long version;
    private Snapshot current;

    DeploymentEvidence(Scope deployment, Clock clock) {
        this.deployment = Objects.requireNonNull(deployment);
        this.clock = clock;
    }

    /** The host verifies the issuer and subtracts clock skew. Publish null to withdraw. */
    public synchronized void replace(long nextVersion, Snapshot snapshot) {
        current = nextVersion > version ? snapshot : null;
        version = Math.max(version, nextVersion);
    }

    synchronized void requireCurrent() {
        Instant now = clock.instant();
        if (current == null || !deployment.equals(current.scope())
                || current.validUntil() == null || !now.isBefore(current.validUntil())
                || current.revocationTrustedUntil() == null || !now.isBefore(current.revocationTrustedUntil())) {
            current = null;
            throw RuntimeBrokerSupport.unavailable("runtime_deployment_evidence_required",
                    "Current Runtime deployment evidence is required", new AdmissionDenied());
        }
    }
}
