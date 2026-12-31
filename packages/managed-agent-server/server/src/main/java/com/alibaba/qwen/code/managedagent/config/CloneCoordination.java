package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorization.CoordinatedManager;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Authority;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Endpoint;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Role;

import java.io.IOException;
import java.nio.channels.ServerSocketChannel;
import java.util.Objects;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

final class CloneCoordination implements CoordinatedManager, AutoCloseable {
    enum Fact { ADOPTED, LOOP_READY, ADMITTED, CUT_OFF, EXITED }

    record Probe(Binding binding, Role role, Fact fact) {
    }

    record Evidence(Probe probe, Binding observed, Role role, Fact fact, long sampledNanos) {
    }

    interface Supervisor {
        // sample Evidence.sampledNanos with this JVM's System.nanoTime().
        // ADMITTED atomically rechecks live roles and ownership before opening the host gate.
        Evidence observe(Probe probe);

        void freeze(Binding binding);

        void revoke(Binding binding, Role role);

        void cutOff(Binding binding);
    }

    private final Binding binding;
    private final Supervisor supervisor;
    private final Endpoint relay;
    private final Endpoint server;
    private final CloneManagement relayChannel;
    private final CloneManagement serverChannel;
    private final AtomicBoolean sealed = new AtomicBoolean();
    private final CountDownLatch localRevoked = new CountDownLatch(1);
    private volatile boolean relayIssued;
    private volatile Runnable localRevoke;
    private volatile Thread revokingThread;

    CloneCoordination(Endpoint relay, Endpoint server, Supervisor supervisor) {
        binding = relay.binding();
        if (relay.role() != Role.RELAY || server.role() != Role.SERVER || !binding.valid()
                || !binding.equals(server.binding()) || relay.path().equals(server.path())
                || relay.device() == server.device() && relay.inode() == server.inode()
                || !relay.manager().equals(server.manager()) || relay.client().user().equals(server.client().user())
                || relay.client().group().equals(server.client().group())) {
            throw new IllegalArgumentException("Clone endpoints refused");
        }
        this.relay = relay;
        this.server = server;
        this.supervisor = Objects.requireNonNull(supervisor);
        relayChannel = new CloneManagement(relay);
        serverChannel = new CloneManagement(server);
    }

    // Blocking for the lifetime of the management link; manager runs one thread per role.
    void serve(Role role, ServerSocketChannel managementListener, Authority authority) {
        try {
            var channel = switch (role) {
                case RELAY -> relayChannel;
                case SERVER -> serverChannel;
            };
            channel.serve(managementListener, endpoint -> issue(endpoint, authority), this::lost);
        } finally {
            lost();
        }
    }

    long issue(Endpoint endpoint, Authority authority) {
        boolean issued = false;
        try {
            long budget = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            if (sealed.get() || endpoint != relay && endpoint != server
                    || endpoint == server && (!relayIssued || !relayReady(budget))) {
                return 0;
            }
            long remaining = authority.remainingNanos(endpoint);
            if (remaining <= 0 || sealed.get()) {
                return 0;
            }
            relayIssued = relayIssued || endpoint == relay;
            issued = !sealed.get();
            return issued ? remaining : 0;
        } finally {
            if (!issued) {
                lost();
            }
        }
    }

    void runRelay(CloneRelay target, ServerSocketChannel dataListener) throws IOException {
        try (dataListener) {
            if (!attach(target::revoke) || relayChannel.subscribe(binding, proof -> {
                if (!sealed.get()) {
                    target.renew(proof);
                }
                if (!target.live()) {
                    lost();
                }
            }, this::lost) == null || sealed.get() || !target.live()) {
                return;
            }
            target.run(dataListener);
        } finally {
            target.revoke();
            lost();
        }
    }

    @Override
    public AutoCloseable subscribe(Binding expected, Consumer<Proof> renew, Runnable revoke) {
        boolean admitted = false;
        var delivered = new AtomicBoolean();
        long readyBudget = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        try {
            if (!binding.equals(expected) || !attach(revoke) || !relayReady(readyBudget) || sealed.get()
                    || serverChannel.subscribe(binding, proof -> {
                        if (!sealed.get()) {
                            renew.accept(proof);
                            delivered.set(true);
                        }
                    }, this::lost) == null || !delivered.get() || sealed.get()) {
                return null;
            }
            long budget = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
            admitted = observed(Role.SERVER, Fact.ADOPTED, budget) && relayReady(budget) && !sealed.get()
                    && observed(Role.SERVER, Fact.ADMITTED, budget) && !sealed.get();
            return admitted ? this : null;
        } finally {
            if (!admitted) {
                lost();
            }
        }
    }

    private synchronized boolean attach(Runnable revoke) {
        if (localRevoke != null || sealed.get()) {
            return false;
        }
        localRevoke = Objects.requireNonNull(revoke);
        return !sealed.get();
    }

    private boolean relayReady(long deadline) {
        return observed(Role.RELAY, Fact.ADOPTED, deadline) && observed(Role.RELAY, Fact.LOOP_READY, deadline);
    }

    private boolean observed(Role role, Fact fact, long deadline) {
        var probe = new Probe(binding, role, fact);
        long start = System.nanoTime();
        try {
            Evidence evidence = start - deadline < 0 ? supervisor.observe(probe) : null;
            long now = System.nanoTime();
            return evidence != null && evidence.probe() == probe && binding.equals(evidence.observed())
                    && evidence.role() == role && evidence.fact() == fact
                    && evidence.sampledNanos() - start >= 0 && now - evidence.sampledNanos() >= 0
                    && now - start >= 0 && now <= deadline;
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            return false;
        }
    }

    boolean hostStopped() {
        long budget = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        return sealed.get() && observed(Role.RELAY, Fact.CUT_OFF, budget) && observed(Role.SERVER, Fact.CUT_OFF, budget)
                && observed(Role.RELAY, Fact.EXITED, budget) && observed(Role.SERVER, Fact.EXITED, budget);
    }

    // Callback threads must never wait on another channel's close latch.
    @Override
    public void lost() {
        if (!sealed.compareAndSet(false, true)) {
            return;
        }
        revokingThread = Thread.currentThread();
        Runnable revoke;
        synchronized (this) {
            revoke = localRevoke;
        }
        try {
            asyncSignal("clone-relay-disconnect", relayChannel::close);
            asyncSignal("clone-server-disconnect", serverChannel::close);
            asyncSignal("clone-freeze", () -> supervisor.freeze(binding));
            asyncSignal("clone-revoke-relay", () -> supervisor.revoke(binding, Role.RELAY));
            asyncSignal("clone-revoke-server", () -> supervisor.revoke(binding, Role.SERVER));
            asyncSignal("clone-cutoff", () -> supervisor.cutOff(binding));
        } finally {
            try {
                if (revoke != null) {
                    signal(revoke);
                }
            } finally {
                localRevoked.countDown();
            }
        }
    }

    private static void asyncSignal(String name, Runnable action) {
        try {
            Thread.ofVirtual().name(name).start(() -> signal(action));
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            signal(action);
        }
    }

    private static void signal(Runnable action) {
        try {
            action.run();
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            System.getLogger(CloneCoordination.class.getName()).log(System.Logger.Level.WARNING,
                    "Clone stop signal unconfirmed");
        }
    }

    @Override
    public void close() {
        lost();
        if (revokingThread != Thread.currentThread()) {
            try {
                localRevoked.await(5, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
