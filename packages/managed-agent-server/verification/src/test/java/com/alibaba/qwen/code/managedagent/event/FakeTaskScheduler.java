package com.alibaba.qwen.code.managedagent.event;

import org.springframework.scheduling.TaskScheduler;
import org.springframework.scheduling.Trigger;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Delayed;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/** A scheduler whose clock and tasks a test advances by hand. */
final class FakeTaskScheduler implements TaskScheduler {
    private final List<Task> tasks = new ArrayList<>();
    long now;

    FakeTaskScheduler(long now) {
        this.now = now;
    }

    long nextAt() {
        return next().at;
    }

    long live() {
        return tasks.stream().filter(task -> !task.cancelled).count();
    }

    void runNext() {
        Task task = next();
        tasks.remove(task);
        now = Math.max(now, task.at);
        task.runnable.run();
    }

    /** Runs the cancelled tasks, as if each had started before its cancel. */
    void runCancelled() {
        List<Task> cancelled = tasks.stream().filter(task -> task.cancelled)
                .toList();
        tasks.removeAll(cancelled);
        cancelled.forEach(task -> task.runnable.run());
    }

    private Task next() {
        return tasks.stream().filter(task -> !task.cancelled)
                .min((left, right) -> Long.compare(left.at, right.at))
                .orElseThrow();
    }

    @Override
    public Clock getClock() {
        return Clock.fixed(Instant.ofEpochMilli(now), ZoneOffset.UTC);
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable task, Instant startTime) {
        Task scheduled = new Task(task, startTime.toEpochMilli());
        tasks.add(scheduled);
        return scheduled;
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable task, Trigger trigger) {
        throw new UnsupportedOperationException();
    }

    @Override
    public ScheduledFuture<?> scheduleAtFixedRate(Runnable task,
            Instant startTime, Duration period) {
        throw new UnsupportedOperationException();
    }

    @Override
    public ScheduledFuture<?> scheduleAtFixedRate(Runnable task,
            Duration period) {
        throw new UnsupportedOperationException();
    }

    @Override
    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable task,
            Instant startTime, Duration delay) {
        throw new UnsupportedOperationException();
    }

    @Override
    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable task,
            Duration delay) {
        throw new UnsupportedOperationException();
    }

    private static final class Task implements ScheduledFuture<Object> {
        private final Runnable runnable;
        private final long at;
        private boolean cancelled;

        Task(Runnable runnable, long at) {
            this.runnable = runnable;
            this.at = at;
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            cancelled = true;
            return true;
        }

        @Override
        public boolean isCancelled() {
            return cancelled;
        }

        @Override
        public boolean isDone() {
            return cancelled;
        }

        @Override
        public Object get() {
            return null;
        }

        @Override
        public Object get(long timeout, TimeUnit unit) {
            return null;
        }

        @Override
        public long getDelay(TimeUnit unit) {
            return 0;
        }

        @Override
        public int compareTo(Delayed other) {
            return 0;
        }
    }
}
