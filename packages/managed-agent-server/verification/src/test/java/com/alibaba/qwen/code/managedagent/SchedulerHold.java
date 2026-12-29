/**
 * Copyright 2026 Alibaba Group
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;

import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Parks a task on every thread of a scheduler until the caller lets them go. */
final class SchedulerHold {
    private SchedulerHold() {
    }

    /**
     * Returns the latch that lets the parked task go, once that task has
     * taken the scheduler's only thread. Fails if it has not taken it
     * within {@code takeWithin}.
     */
    static CountDownLatch hold(Executor scheduler, Duration takeWithin) throws InterruptedException {
        CountDownLatch release = new CountDownLatch(1);
        park(scheduler, 1, release, takeWithin);
        return release;
    }

    /**
     * Also parks the pool the scheduler hands its work to. The scheduler goes
     * first, so nothing new reaches the pool, and a pool with every thread
     * parked has finished the work it had.
     */
    static CountDownLatch hold(Executor scheduler, ThreadPoolTaskExecutor pool, Duration takeWithin)
            throws InterruptedException {
        CountDownLatch release = hold(scheduler, takeWithin);
        park(pool, pool.getMaxPoolSize(), release, takeWithin);
        return release;
    }

    private static void park(Executor executor, int threads, CountDownLatch release, Duration takeWithin)
            throws InterruptedException {
        CountDownLatch held = new CountDownLatch(threads);
        boolean taken = false;
        try {
            for (int thread = 0; thread < threads; thread++) {
                executor.execute(() -> {
                    held.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                });
            }
            taken = held.await(takeWithin.toMillis(), TimeUnit.MILLISECONDS);
        } finally {
            // A hold that never took is still queued: released here, it
            // returns as soon as it runs instead of parking a thread with
            // no caller left to let it go.
            if (!taken) {
                release.countDown();
            }
        }
        assertThat(taken)
                .as("the scheduler takes the hold")
                .isTrue();
    }
}
