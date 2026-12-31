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
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.LongPredicate;

final class CloneCoordination implements CoordinatedManager, AutoCloseable {
    enum Fact { ADOPTED, LOOP_READY, ADMITTED, CUT_OFF, EXITED }

    record Probe(Binding binding, Role role, Fact fact, long deadlineNanos) {
    }

    record Evidence(Probe probe, Binding observed, Role role, Fact fact, long sampledNanos) {
    }

    interface Supervisor {
        // sample Evidence.sampledNanos with this JVM's System.nanoTime().
        // ADMITTED atomically rechecks deadlineNanos, permanent freeze, live roles and ownership at the gate.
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
    private final AtomicBoolean checkingStop = new AtomicBoolean();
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
            if (sealed.get() || endpoint != relay && endpoint != server
                    || endpoint == server && (!relayIssued || !within(2, this::relayReady))) {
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
        try {
            if (!binding.equals(expected) || !attach(revoke) || !within(2, this::relayReady) || sealed.get()
                    || serverChannel.subscribe(binding, proof -> {
                        if (!sealed.get()) {
                            renew.accept(proof);
                            delivered.set(true);
                        }
                    }, this::lost) == null || !delivered.get() || sealed.get()) {
                return null;
            }
            admitted = within(3, deadline -> observed(Role.SERVER, Fact.ADOPTED, deadline)
                    && relayReady(deadline) && !sealed.get() && observed(Role.SERVER, Fact.ADMITTED, deadline))
                    && !sealed.get();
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

    private static boolean within(int seconds, LongPredicate check) {
        if (Thread.currentThread().isInterrupted()) {
            return false;
        }
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        var task = new FutureTask<>(() -> check.test(deadline));
        try {
            Thread.ofVirtual().name("clone-probe").inheritInheritableThreadLocals(false).start(task);
            return task.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS) && System.nanoTime() - deadline < 0;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (ExecutionException | TimeoutException | RuntimeException | AssertionError | LinkageError unavailable) {
            return false;
        } finally {
            if (!task.isDone()) {
                // Interrupting a probe can synchronously close its I/O on the interrupting thread.
                asyncSignal("clone-probe-cancel", () -> task.cancel(true));
            }
        }
    }

    private boolean observed(Role role, Fact fact, long deadline) {
        var probe = new Probe(binding, role, fact, deadline);
        long start = System.nanoTime();
        if (start - deadline >= 0 || Thread.currentThread().isInterrupted()) {
            return false;
        }
        Evidence evidence = supervisor.observe(probe);
        long now = System.nanoTime();
        return evidence != null && evidence.probe() == probe && binding.equals(evidence.observed())
                && evidence.role() == role && evidence.fact() == fact
                && evidence.sampledNanos() - start >= 0 && now - evidence.sampledNanos() >= 0
                && now - start >= 0 && now - probe.deadlineNanos() < 0;
    }

    boolean hostStopped() {
        return sealed.get() && within(5, deadline -> {
            // A supervisor that ignores interruption may outlive the caller's timeout.
            if (!checkingStop.compareAndSet(false, true)) {
                return false;
            }
            try {
                return observed(Role.RELAY, Fact.CUT_OFF, deadline) && observed(Role.SERVER, Fact.CUT_OFF, deadline)
                        && observed(Role.RELAY, Fact.EXITED, deadline) && observed(Role.SERVER, Fact.EXITED, deadline);
            } finally {
                checkingStop.set(false);
            }
        });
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
            Thread.ofVirtual().name(name).inheritInheritableThreadLocals(false).start(() -> signal(action));
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            System.getLogger(CloneCoordination.class.getName()).log(System.Logger.Level.WARNING,
                    "Clone stop signal dispatch failed: {0}", name);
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
