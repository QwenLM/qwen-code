package com.alibaba.qwen.code.managedagent.event;

import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

class MaterializePassTriggerTest {
    private static final Duration SPACING = Duration.ofMillis(100);

    @Test
    void startsWithAPassAndThenWaitsForTheFallback() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);

        trigger.start(record(scheduler, passes, false));
        scheduler.runNext();

        assertThat(passes).containsExactly(10_000L);
        assertThat(scheduler.nextAt()).isEqualTo(11_000L);
    }

    @Test
    void aCommitBringsThePassForwardToTheSpacing() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);
        trigger.start(record(scheduler, passes, false));
        scheduler.runNext();

        scheduler.now = 10_030;
        trigger.committed();
        assertThat(scheduler.nextAt()).isEqualTo(10_100L);
        scheduler.now = 10_400;
        trigger.committed();
        assertThat(scheduler.nextAt()).isEqualTo(10_100L);
        scheduler.runNext();

        assertThat(passes).containsExactly(10_000L, 10_400L);
        assertThat(scheduler.live()).isEqualTo(1);
        assertThat(scheduler.nextAt()).isEqualTo(11_400L);
    }

    @Test
    void aPassThatDidWorkIsFollowedAfterTheSpacing() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);
        boolean[] work = {true};
        trigger.start(() -> {
            passes.add(scheduler.now);
            return work[0];
        });

        scheduler.runNext();
        assertThat(scheduler.nextAt()).isEqualTo(10_100L);
        work[0] = false;
        scheduler.now = 10_100;
        scheduler.runNext();

        assertThat(passes).containsExactly(10_000L, 10_100L);
        assertThat(scheduler.nextAt()).isEqualTo(11_100L);
    }

    @Test
    void pacedDeltasGetAPassWhenTheyFallDue() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ofSeconds(2));
        trigger.start(record(scheduler, passes, false));
        scheduler.runNext();

        scheduler.now = 10_030;
        trigger.committed();
        scheduler.now = 10_100;
        scheduler.runNext();
        // The fallback comes first; the due time, rounded up to the
        // spacing, follows it.
        assertThat(scheduler.nextAt()).isEqualTo(11_100L);
        scheduler.now = 11_100;
        scheduler.runNext();
        assertThat(scheduler.nextAt()).isEqualTo(12_100L);
        scheduler.now = 12_100;
        scheduler.runNext();

        assertThat(passes).containsExactly(10_000L, 10_100L, 11_100L,
                12_100L);
        assertThat(scheduler.nextAt()).isEqualTo(13_100L);
    }

    @Test
    void aCommitDuringAPassGetsAPassAfterIt() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger[] trigger = {new MaterializePassTrigger(
                scheduler, SPACING, Duration.ZERO)};
        trigger[0].start(() -> {
            passes.add(scheduler.now);
            if (passes.size() == 1) {
                trigger[0].committed();
            }
            return false;
        });

        scheduler.runNext();

        assertThat(scheduler.live()).isEqualTo(1);
        assertThat(scheduler.nextAt()).isEqualTo(10_100L);
    }

    @Test
    void aReplacedPassThatAlreadyStartedDoesNothing() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);
        trigger.start(record(scheduler, passes, false));
        scheduler.runNext();
        scheduler.now = 10_030;
        trigger.committed();

        scheduler.runCancelled();

        assertThat(passes).containsExactly(10_000L);
        assertThat(scheduler.live()).isEqualTo(1);
        assertThat(scheduler.nextAt()).isEqualTo(10_100L);
    }

    @Test
    void aFailedPassStillSchedulesTheNext() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);
        trigger.start(() -> {
            throw new IllegalStateException("database down");
        });

        scheduler.runNext();

        assertThat(scheduler.nextAt()).isEqualTo(11_000L);
    }

    @Test
    void closingStopsThePasses() throws Exception {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        List<Long> passes = new ArrayList<>();
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ZERO);

        trigger.start(record(scheduler, passes, false)).close();
        trigger.committed();

        assertThat(scheduler.live()).isZero();
        assertThat(passes).isEmpty();
    }

    @Test
    void commitsBeforeStartWaitForIt() {
        FakeTaskScheduler scheduler = new FakeTaskScheduler(10_000);
        MaterializePassTrigger trigger = new MaterializePassTrigger(scheduler,
                SPACING, Duration.ofSeconds(2));

        trigger.committed();

        assertThat(scheduler.live()).isZero();
    }

    private static BooleanSupplier record(FakeTaskScheduler scheduler,
            List<Long> passes, boolean work) {
        return () -> {
            passes.add(scheduler.now);
            return work;
        };
    }
}
