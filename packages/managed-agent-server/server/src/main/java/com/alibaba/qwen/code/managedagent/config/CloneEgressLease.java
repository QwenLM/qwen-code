package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneEgress;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;

import java.nio.file.Path;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

final class CloneEgressLease implements CloneEgress {
    record Binding(String tenant, String actor, String version, String workerSha256, Path socket, String identity,
            String hostId, String bootId, String instanceId, String policySha256, long generation) {
        boolean valid() {
            return !StringUtils.isAnyBlank(tenant, actor, version, workerSha256, identity, hostId, bootId,
                    instanceId, policySha256) && generation > 0 && workerSha256.matches("[0-9a-f]{64}")
                    && policySha256.matches("[0-9a-f]{64}") && identity.matches("[0-9]+:[0-9]+")
                    && socket != null && socket.isAbsolute() && socket.equals(socket.normalize());
        }
    }

    // Only the authenticated manager adapter may submit proofs. Challenge ticks belong to this JVM.
    record Proof(Binding binding, long sequence, long challengeNanos, long ttlNanos) {
        boolean live(long now) {
            long age = now - challengeNanos;
            return age >= 0 && age < ttlNanos && ttlNanos <= TimeUnit.SECONDS.toNanos(30);
        }
    }

    private final Binding expected;
    private final LongSupplier clock;
    private Proof current;
    private boolean closed;

    CloneEgressLease(Binding expected, ManagedAgentSettings settings) {
        this(expected, settings, System::nanoTime);
    }

    CloneEgressLease(Binding expected, ManagedAgentSettings settings, LongSupplier clock) {
        this.expected = expected;
        this.clock = clock;
        closed = expected == null || !expected.valid()
                || !expected.workerSha256().equals(settings.getRuntimeBroker().getProviderOptions().get("git-clone-sha256"));
    }

    synchronized void renew(Proof proof) {
        if (closed) {
            return;
        }
        try {
            long now = clock.getAsLong();
            if (proof != null && expected.equals(proof.binding()) && proof.live(now) && proof.sequence() > 0
                    && (current == null || current.live(now) && proof.sequence() > current.sequence()
                    && proof.challengeNanos() - current.challengeNanos() > 0)) {
                current = proof;
            } else {
                revoke();
            }
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            revoke();
        }
    }

    synchronized void revoke() {
        closed = true;
        current = null;
    }

    @Override
    public synchronized boolean githubOnly(String tenant, String actor, String version, Path socket, String identity) {
        try {
            if (current != null && current.live(clock.getAsLong()) && expected.tenant().equals(tenant)
                    && expected.actor().equals(actor) && expected.version().equals(version)
                    && expected.socket().equals(socket) && expected.identity().equals(identity)) {
                return true;
            }
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            revoke();
            return false;
        }
        revoke();
        return false;
    }
}
