package com.alibaba.qwen.code.runtimebroker.service;

import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.AbstractExecutorService;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Delayed;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.RunnableFuture;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Decouples lightweight timer firing from blocking coordination work: a single
 * daemon timer thread dispatches each due callback onto a named virtual thread
 * so slow JDBC or transport I/O for one tenant/execution never stalls timers
 * for unrelated work.
 */
final class CoordinationScheduler extends AbstractExecutorService
        implements ScheduledExecutorService {
    private final ScheduledThreadPoolExecutor timer;
    private final ExecutorService workers;
    private final AtomicBoolean stoppedNow = new AtomicBoolean();
    private final Set<Runnable> pendingShutdownCancels = ConcurrentHashMap.newKeySet();

    CoordinationScheduler(String namePrefix) {
        Objects.requireNonNull(namePrefix, "namePrefix");
        ScheduledThreadPoolExecutor timerExecutor = new ScheduledThreadPoolExecutor(
                1,
                Thread.ofPlatform().daemon().name(namePrefix + "-timer").factory());
        timerExecutor.setRemoveOnCancelPolicy(true);
        timerExecutor.setExecuteExistingDelayedTasksAfterShutdownPolicy(false);
        this.timer = timerExecutor;
        this.workers = Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name(namePrefix + "-", 0).factory());
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable command, long delay, TimeUnit unit) {
        Objects.requireNonNull(command, "command");
        Objects.requireNonNull(unit, "unit");
        return schedule(() -> {
            command.run();
            return null;
        }, delay, unit);
    }

    @Override
    public <V> ScheduledFuture<V> schedule(Callable<V> callable, long delay, TimeUnit unit) {
        Objects.requireNonNull(callable, "callable");
        Objects.requireNonNull(unit, "unit");
        OneShotScheduledFuture<V> handle = new OneShotScheduledFuture<>(callable);
        handle.scheduleNextTimer(Math.max(0L, delay), unit, true);
        return handle;
    }

    @Override
    public ScheduledFuture<?> scheduleAtFixedRate(Runnable command, long initialDelay,
            long period, TimeUnit unit) {
        Objects.requireNonNull(command, "command");
        Objects.requireNonNull(unit, "unit");
        if (period <= 0L) {
            throw new IllegalArgumentException("period must be positive");
        }
        return schedulePeriodic(command, initialDelay, period, unit, true);
    }

    @Override
    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable command, long initialDelay,
            long delay, TimeUnit unit) {
        Objects.requireNonNull(command, "command");
        Objects.requireNonNull(unit, "unit");
        if (delay <= 0L) {
            throw new IllegalArgumentException("delay must be positive");
        }
        return schedulePeriodic(command, initialDelay, delay, unit, false);
    }

    private ScheduledFuture<?> schedulePeriodic(Runnable command, long initialDelay,
            long interval, TimeUnit unit, boolean fixedRate) {
        long initialDelayNanos = unit.toNanos(Math.max(0L, initialDelay));
        long intervalNanos = unit.toNanos(interval);
        PeriodicScheduledFuture handle = new PeriodicScheduledFuture(
                command, initialDelayNanos, intervalNanos, fixedRate);
        handle.scheduleInitial();
        return handle;
    }

    @Override
    public void execute(Runnable command) {
        Objects.requireNonNull(command, "command");
        if (timer.isShutdown()) {
            throw new RejectedExecutionException("Coordination scheduler is shut down.");
        }
        workers.execute(() -> {
            if (stoppedNow.get()) {
                if (command instanceof RunnableFuture<?> future) {
                    future.cancel(false);
                }
                return;
            }
            command.run();
        });
    }

    @Override
    public void shutdown() {
        timer.shutdown();
        cancelPendingOnShutdown();
        workers.shutdown();
    }

    @Override
    public List<Runnable> shutdownNow() {
        stoppedNow.set(true);
        List<Runnable> pending = timer.shutdownNow();
        cancelPendingOnShutdown();
        workers.shutdownNow();
        return pending;
    }

    private void cancelPendingOnShutdown() {
        for (Runnable cancel : List.copyOf(pendingShutdownCancels)) {
            if (pendingShutdownCancels.remove(cancel)) {
                cancel.run();
            }
        }
    }

    @Override
    public boolean isShutdown() {
        return timer.isShutdown() || workers.isShutdown();
    }

    @Override
    public boolean isTerminated() {
        return timer.isTerminated() && workers.isTerminated();
    }

    @Override
    public boolean awaitTermination(long timeout, TimeUnit unit) throws InterruptedException {
        Objects.requireNonNull(unit, "unit");
        long deadlineNanos = System.nanoTime() + unit.toNanos(Math.max(0L, timeout));
        if (!timer.awaitTermination(Math.max(0L, deadlineNanos - System.nanoTime()), TimeUnit.NANOSECONDS)) {
            return false;
        }
        return workers.awaitTermination(Math.max(0L, deadlineNanos - System.nanoTime()), TimeUnit.NANOSECONDS);
    }

    /**
     * Shared timer/worker bookkeeping for one-shot and periodic tasks:
     * {@link #state} is the single atomic terminal state so cancellation only
     * interrupts the running thread when it wins the terminal transition, and
     * tasks run through {@code workers.execute(...)} so {@code cancel(false)}
     * never detaches an in-flight virtual thread from {@code workers} before
     * {@code run()} actually exits.
     */
    private abstract class ScheduledDispatch<V> implements ScheduledFuture<V> {
        private static final int ACTIVE = 0;
        private static final int COMPLETED = 1;
        private static final int CANCELLED = 2;

        private final AtomicInteger state = new AtomicInteger(ACTIVE);
        private final CompletableFuture<V> outcome = new CompletableFuture<>();
        private final AtomicReference<ScheduledFuture<?>> currentTimer = new AtomicReference<>();
        private final AtomicReference<Thread> runningThread = new AtomicReference<>();
        private final Runnable shutdownCancel = this::cancelOnShutdown;

        protected final void scheduleNextTimer(long delay, TimeUnit unit, boolean rethrowRejected) {
            pendingShutdownCancels.add(shutdownCancel);
            try {
                ScheduledFuture<?> scheduled = timer.schedule(this::dispatch, delay, unit);
                currentTimer.set(scheduled);
                if (state.get() != ACTIVE || isShutdown()) {
                    pendingShutdownCancels.remove(shutdownCancel);
                    scheduled.cancel(false);
                    cancelOutcome();
                }
            } catch (RejectedExecutionException rejected) {
                pendingShutdownCancels.remove(shutdownCancel);
                if (rethrowRejected) {
                    throw rejected;
                }
                cancelOutcome();
            } catch (RuntimeException failure) {
                pendingShutdownCancels.remove(shutdownCancel);
                throw failure;
            }
        }

        private void dispatch() {
            if (state.get() != ACTIVE || isShutdown()) {
                pendingShutdownCancels.remove(shutdownCancel);
                cancelOutcome();
                return;
            }
            try {
                workers.execute(this::executeOnWorker);
            } catch (RejectedExecutionException ignored) {
                pendingShutdownCancels.remove(shutdownCancel);
                cancelOutcome();
            }
        }

        private void executeOnWorker() {
            Thread current = Thread.currentThread();
            runningThread.set(current);
            try {
                pendingShutdownCancels.remove(shutdownCancel);
                if (state.get() != ACTIVE || stoppedNow.get()) {
                    cancelOutcome();
                    return;
                }
                runTask();
            } finally {
                runningThread.compareAndSet(current, null);
            }
        }

        protected abstract void runTask();

        protected final void completeOutcome(V value) {
            if (state.compareAndSet(ACTIVE, COMPLETED)) {
                outcome.complete(value);
            }
        }

        protected final void failOutcome(Throwable failure) {
            if (state.compareAndSet(ACTIVE, COMPLETED)) {
                outcome.completeExceptionally(failure);
            }
        }

        protected final void cancelOutcome() {
            if (state.compareAndSet(ACTIVE, CANCELLED)) {
                outcome.cancel(false);
            }
        }

        protected final boolean isOutcomeDone() {
            return state.get() != ACTIVE;
        }

        private void cancelOnShutdown() {
            cancelOutcome();
        }

        @Override
        public long getDelay(TimeUnit unit) {
            ScheduledFuture<?> scheduled = currentTimer.get();
            return scheduled == null ? 0L : scheduled.getDelay(unit);
        }

        @Override
        public int compareTo(Delayed other) {
            if (other == this) {
                return 0;
            }
            return Long.compare(getDelay(TimeUnit.NANOSECONDS), other.getDelay(TimeUnit.NANOSECONDS));
        }

        @Override
        public final boolean cancel(boolean mayInterruptIfRunning) {
            if (!state.compareAndSet(ACTIVE, CANCELLED)) {
                return false;
            }
            outcome.cancel(false);
            pendingShutdownCancels.remove(shutdownCancel);
            ScheduledFuture<?> scheduled = currentTimer.getAndSet(null);
            if (scheduled != null) {
                scheduled.cancel(false);
            }
            if (mayInterruptIfRunning) {
                Thread runner = runningThread.get();
                if (runner != null) {
                    runner.interrupt();
                }
            }
            return true;
        }

        @Override
        public boolean isCancelled() {
            return outcome.isCancelled();
        }

        @Override
        public boolean isDone() {
            return outcome.isDone();
        }

        @Override
        public V get() throws InterruptedException, ExecutionException {
            return outcome.get();
        }

        @Override
        public V get(long timeout, TimeUnit unit)
                throws InterruptedException, ExecutionException, TimeoutException {
            return outcome.get(timeout, unit);
        }
    }

    private final class OneShotScheduledFuture<V> extends ScheduledDispatch<V> {
        private final Callable<V> task;

        private OneShotScheduledFuture(Callable<V> task) {
            this.task = task;
        }

        @Override
        protected void runTask() {
            try {
                completeOutcome(task.call());
            } catch (Throwable failure) {
                failOutcome(failure);
            }
        }
    }

    private final class PeriodicScheduledFuture extends ScheduledDispatch<Void> {
        private final Runnable command;
        private final long initialDelayNanos;
        private final long intervalNanos;
        private final boolean fixedRate;
        private volatile long firstRunNanos;
        private volatile long executions;

        private PeriodicScheduledFuture(Runnable command, long initialDelayNanos,
                long intervalNanos, boolean fixedRate) {
            this.command = command;
            this.initialDelayNanos = initialDelayNanos;
            this.intervalNanos = intervalNanos;
            this.fixedRate = fixedRate;
        }

        private void scheduleInitial() {
            firstRunNanos = System.nanoTime() + initialDelayNanos;
            scheduleNextTimer(initialDelayNanos, TimeUnit.NANOSECONDS, true);
        }

        @Override
        protected void runTask() {
            if (isOutcomeDone() || isShutdown()) {
                cancelOutcome();
                return;
            }
            try {
                command.run();
            } catch (Throwable failure) {
                failOutcome(failure);
                return;
            }
            if (isOutcomeDone() || isShutdown()) {
                cancelOutcome();
                return;
            }
            long nextCount = executions + 1L;
            executions = nextCount;
            long nextDelayNanos = fixedRate
                    ? Math.max(0L, (firstRunNanos + nextCount * intervalNanos) - System.nanoTime())
                    : intervalNanos;
            scheduleNextTimer(nextDelayNanos, TimeUnit.NANOSECONDS, false);
        }
    }
}
