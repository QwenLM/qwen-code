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
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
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
        DispatchedScheduledFuture<V> handle = new DispatchedScheduledFuture<>(callable);
        handle.schedule(Math.max(0L, delay), unit);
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
        workers.execute(command);
    }

    @Override
    public void shutdown() {
        timer.shutdown();
        cancelPendingOnShutdown();
        workers.shutdown();
    }

    @Override
    public List<Runnable> shutdownNow() {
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

    private final class DispatchedScheduledFuture<V> implements ScheduledFuture<V> {
        private final Callable<V> task;
        private final CompletableFuture<V> outcome = new CompletableFuture<>();
        private final AtomicReference<Future<?>> workerFuture = new AtomicReference<>();
        private final AtomicBoolean cancelled = new AtomicBoolean();
        private final Runnable shutdownCancel = this::cancelOnShutdown;
        private volatile boolean interruptOnCancel;
        private volatile ScheduledFuture<?> timerFuture;

        private DispatchedScheduledFuture(Callable<V> task) {
            this.task = task;
        }

        private void schedule(long delay, TimeUnit unit) {
            pendingShutdownCancels.add(shutdownCancel);
            try {
                ScheduledFuture<?> scheduled = timer.schedule(this::dispatch, delay, unit);
                this.timerFuture = scheduled;
                if (cancelled.get()) {
                    scheduled.cancel(false);
                }
            } catch (RuntimeException failure) {
                pendingShutdownCancels.remove(shutdownCancel);
                throw failure;
            }
        }

        private void dispatch() {
            pendingShutdownCancels.remove(shutdownCancel);
            if (cancelled.get() || isShutdown()) {
                outcome.cancel(false);
                return;
            }
            try {
                Future<?> submitted = workers.submit(() -> {
                    if (cancelled.get()) {
                        outcome.cancel(false);
                        return;
                    }
                    try {
                        outcome.complete(task.call());
                    } catch (Throwable failure) {
                        outcome.completeExceptionally(failure);
                    }
                });
                workerFuture.set(submitted);
                if (cancelled.get()) {
                    submitted.cancel(interruptOnCancel);
                }
            } catch (RejectedExecutionException ignored) {
                outcome.cancel(false);
            }
        }

        private void cancelOnShutdown() {
            cancelled.set(true);
            outcome.cancel(false);
        }

        @Override
        public long getDelay(TimeUnit unit) {
            ScheduledFuture<?> scheduled = timerFuture;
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
        public boolean cancel(boolean mayInterruptIfRunning) {
            if (outcome.isDone()) {
                return false;
            }
            if (mayInterruptIfRunning) {
                interruptOnCancel = true;
            }
            cancelled.set(true);
            pendingShutdownCancels.remove(shutdownCancel);
            ScheduledFuture<?> scheduled = timerFuture;
            if (scheduled != null) {
                scheduled.cancel(false);
            }
            Future<?> running = workerFuture.get();
            if (running != null) {
                running.cancel(mayInterruptIfRunning);
            }
            return outcome.cancel(mayInterruptIfRunning);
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

    private final class PeriodicScheduledFuture implements ScheduledFuture<Void> {
        private final Runnable command;
        private final long initialDelayNanos;
        private final long intervalNanos;
        private final boolean fixedRate;
        private final CompletableFuture<Void> outcome = new CompletableFuture<>();
        private final AtomicReference<ScheduledFuture<?>> currentTimer = new AtomicReference<>();
        private final AtomicReference<Future<?>> currentWorker = new AtomicReference<>();
        private final AtomicBoolean cancelled = new AtomicBoolean();
        private final Runnable shutdownCancel = this::cancelOnShutdown;
        private volatile boolean interruptOnCancel;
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
            pendingShutdownCancels.add(shutdownCancel);
            try {
                ScheduledFuture<?> scheduled = timer.schedule(
                        this::dispatch, initialDelayNanos, TimeUnit.NANOSECONDS);
                currentTimer.set(scheduled);
                if (cancelled.get()) {
                    scheduled.cancel(false);
                }
            } catch (RuntimeException failure) {
                pendingShutdownCancels.remove(shutdownCancel);
                throw failure;
            }
        }

        private void dispatch() {
            pendingShutdownCancels.remove(shutdownCancel);
            if (cancelled.get() || isShutdown()) {
                outcome.cancel(false);
                return;
            }
            try {
                Future<?> submitted = workers.submit(this::runAndReschedule);
                currentWorker.set(submitted);
                if (cancelled.get()) {
                    submitted.cancel(interruptOnCancel);
                }
            } catch (RejectedExecutionException ignored) {
                outcome.cancel(false);
            }
        }

        private void runAndReschedule() {
            if (cancelled.get() || isShutdown()) {
                outcome.cancel(false);
                return;
            }
            try {
                command.run();
            } catch (Throwable failure) {
                outcome.completeExceptionally(failure);
                return;
            }
            if (cancelled.get() || isShutdown()) {
                outcome.cancel(false);
                return;
            }
            long nextCount = executions + 1L;
            executions = nextCount;
            long nextDelayNanos = fixedRate
                    ? Math.max(0L, (firstRunNanos + nextCount * intervalNanos) - System.nanoTime())
                    : intervalNanos;
            pendingShutdownCancels.add(shutdownCancel);
            try {
                ScheduledFuture<?> scheduled = timer.schedule(
                        this::dispatch, nextDelayNanos, TimeUnit.NANOSECONDS);
                currentTimer.set(scheduled);
                if (cancelled.get() || isShutdown()) {
                    pendingShutdownCancels.remove(shutdownCancel);
                    scheduled.cancel(false);
                    outcome.cancel(false);
                }
            } catch (RejectedExecutionException ignored) {
                pendingShutdownCancels.remove(shutdownCancel);
                outcome.cancel(false);
            }
        }

        private void cancelOnShutdown() {
            cancelled.set(true);
            outcome.cancel(false);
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
        public boolean cancel(boolean mayInterruptIfRunning) {
            if (outcome.isDone()) {
                return false;
            }
            if (mayInterruptIfRunning) {
                interruptOnCancel = true;
            }
            cancelled.set(true);
            pendingShutdownCancels.remove(shutdownCancel);
            ScheduledFuture<?> scheduled = currentTimer.get();
            if (scheduled != null) {
                scheduled.cancel(false);
            }
            Future<?> running = currentWorker.get();
            if (running != null) {
                running.cancel(mayInterruptIfRunning);
            }
            return outcome.cancel(mayInterruptIfRunning);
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
        public Void get() throws InterruptedException, ExecutionException {
            return outcome.get();
        }

        @Override
        public Void get(long timeout, TimeUnit unit)
                throws InterruptedException, ExecutionException, TimeoutException {
            return outcome.get(timeout, unit);
        }
    }
}
