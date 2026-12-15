package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandBacklog;
import io.micrometer.core.instrument.binder.MeterBinder;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessClaimDemandGaugesTest {
    @Test
    void bothGaugesReadOneBacklogUntilItIsFiveSecondsOld() {
        var placements = mock(HarnessPlacementStore.class);
        when(placements.demandBacklog()).thenReturn(new DemandBacklog(3, 7_000), new DemandBacklog(0, 0));
        var gauges = new HarnessClaimDemandGauges(placements);
        var registry = new SimpleMeterRegistry();
        gauges.bindTo(registry);
        var demand = registry.get("managed.harness.claim.demand").gauge();
        var oldestAge = registry.get("managed.harness.claim.oldest_age").timeGauge();

        assertThat(demand.value()).isEqualTo(3);
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isEqualTo(7_000);
        verify(placements, times(1)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(4));
        assertThat(demand.value()).isEqualTo(3);
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isEqualTo(7_000);
        verify(placements, times(1)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(6));
        assertThat(demand.value()).isZero();
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isZero();
        verify(placements, times(2)).demandBacklog();
    }

    @Test
    void failedReadPublishesNaNAndBacksOffForTheCacheWindow() {
        var placements = mock(HarnessPlacementStore.class);
        when(placements.demandBacklog())
                .thenThrow(new IllegalStateException("database down"))
                .thenReturn(new DemandBacklog(3, 7_000))
                .thenThrow(new IllegalStateException("database down again"))
                .thenReturn(new DemandBacklog(1, 2_000));
        var gauges = new HarnessClaimDemandGauges(placements);
        var registry = new SimpleMeterRegistry();
        gauges.bindTo(registry);
        var demand = registry.get("managed.harness.claim.demand").gauge();
        var oldestAge = registry.get("managed.harness.claim.oldest_age").timeGauge();

        assertThat(demand.value()).isNaN();
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isNaN();
        verify(placements, times(1)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(4));
        assertThat(demand.value()).isNaN();
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isNaN();
        verify(placements, times(1)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(6));
        assertThat(demand.value()).isEqualTo(3);
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isEqualTo(7_000);
        verify(placements, times(2)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(6));
        assertThat(demand.value()).isNaN();
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isNaN();
        verify(placements, times(3)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(4));
        assertThat(demand.value()).isNaN();
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isNaN();
        verify(placements, times(3)).demandBacklog();

        ReflectionTestUtils.setField(gauges, "readAt", System.nanoTime() - TimeUnit.SECONDS.toNanos(6));
        assertThat(demand.value()).isEqualTo(1);
        assertThat(oldestAge.value(TimeUnit.MILLISECONDS)).isEqualTo(2_000);
        verify(placements, times(4)).demandBacklog();
    }

    @Test
    void gaugesAreRegisteredOnlyWhenHarnessIsEnabled() {
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(HarnessConfiguration.ClaimDemandGauges.class)
                .withBean(HarnessPlacementStore.class, () -> mock(HarnessPlacementStore.class));
        runner.run(context -> assertThat(context).doesNotHaveBean(MeterBinder.class));
        runner.withPropertyValues("qwen.managed-agent.harness.enabled=true")
                .run(context -> assertThat(context).hasSingleBean(MeterBinder.class));
    }
}
