package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence;

import java.util.Objects;
import java.util.function.Consumer;

/**
 * Trusted host guarantee: every route and reusable binding belongs to this deployment.
 * The callback receives the initially closed gate once and owns verified updates and withdrawals.
 */
public record DeploymentEvidenceHost(DeploymentEvidence.Scope scope, Consumer<DeploymentEvidence> attach) {
    public DeploymentEvidenceHost {
        Objects.requireNonNull(scope, "Deployment scope required");
        Objects.requireNonNull(attach, "Deployment evidence callback required");
    }
}
