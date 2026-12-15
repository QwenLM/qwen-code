package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedArtifactConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedArtifactSchedulingTest {
    @Configuration
    @EnableScheduling
    static class SchedulingHarness {}

    @Test
    void slowOriginalPublicationReadDoesNotStallMessageMaterializer() throws Exception {
        var fixture = ToolPublicationStoreTest.apiFixture();
        CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        var data = mock(ToolPublicationDataStore.class, org.mockito.Mockito.withSettings()
                .spiedInstance(fixture.publications()).defaultAnswer(invocation -> {
                    if ("readResource".equals(invocation.getMethod().getName())) {
                        entered.countDown();
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("fixture release timeout");
                        }
                    }
                    return invocation.callRealMethod();
                }));
        var beans = new StaticListableBeanFactory();
        beans.addBean("publication", data);
        var provider = beans.getBeanProvider(ToolPublicationDataStore.class);
        ToolPublicationStoreTest.releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc()
                .update(
                        "UPDATE ma_operation SET state='PENDING',"
                            + " available_at=0 WHERE operation_kind='TOOL_RESULT_PROJECTION'");
        var state = mock(AgentStateStore.class);
        AtomicInteger materialized = new AtomicInteger();
        when(state.findMaterializationTargets(anyInt()))
                .thenReturn(List.of(new MaterializationTarget("tenant-1", "other-live-session")));
        doAnswer(
                        invocation -> {
                            materialized.incrementAndGet();
                            return null;
                        })
                .when(state)
                .materializeNextBatch(eq("tenant-1"), eq("other-live-session"), anyInt());
        var context = new AnnotationConfigApplicationContext();
        context.register(
                SchedulingHarness.class,
                TaskSchedulingAutoConfiguration.class,
                ManagedArtifactConfiguration.class);
        context.registerBean(
                ManagedAgentProperties.class,
                fixture::properties);
        context.registerBean(HarnessRules.class, SdkHarnessRules::new);
        context.registerBean(
                com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy.class,
                fixture::policy);
        context.registerBean(
                "materializer", MessageMaterializer.class,
                () -> new MessageMaterializer(state));
        context.registerBean(
                "projector",
                ManagedToolResultProjector.class,
                () ->
                        new ManagedToolResultProjector(
                                fixture.results(),
                                fixture.jdbc(),
                                provider,
                                new ToolPublicationArtifactReader(provider),
                                fixture.policy(),
                                fixture.properties()));
        try {
            context.refresh();
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
            int before = materialized.get();
            Thread.sleep(450);
            int after = materialized.get();
            release.countDown();
            assertThat(after).isGreaterThan(before);
        } finally {
            release.countDown();
            context.close();
        }
    }

    @Test
    void messageMaterializerTriggerSpacesPassesByTheTypedInterval() {
        // The typed property, not a hardcoded constant, is the spacing:
        // mutating messageMaterializerTrigger to use a literal Duration
        // turns this red.
        var properties = new ManagedAgentProperties();
        properties.getEvents().setMaterializeInterval(
                java.time.Duration.ofMillis(10));
        ThreadPoolTaskScheduler scheduler = mock(ThreadPoolTaskScheduler.class);
        java.time.Instant start = java.time.Instant.ofEpochMilli(50_000);
        when(scheduler.getClock()).thenReturn(
                java.time.Clock.fixed(start, java.time.ZoneOffset.UTC));
        var configuration = new ManagedArtifactConfiguration();
        configuration.messageMaterializerTask(
                configuration.messageMaterializerTrigger(scheduler, properties),
                new MessageMaterializer(mock(AgentStateStore.class)) {
                    @Override
                    public boolean materialize() {
                        return true;
                    }
                });
        var pass = org.mockito.ArgumentCaptor.forClass(Runnable.class);
        verify(scheduler).schedule(pass.capture(), eq(start));

        pass.getValue().run();

        verify(scheduler).schedule(any(Runnable.class),
                eq(start.plusMillis(10)));
    }

    // Parks Boot's shared one-thread scheduler with a long-running
    // @Scheduled sibling: the materialize pass must keep firing on its own
    // pool. This is the arm the publication/preview parking tests cannot
    // see — their slow sibling lives on another dedicated scheduler.
    @Test
    void materializerKeepsPassingWhileTheSharedDefaultPoolIsParked()
            throws Exception {
        var state = mock(AgentStateStore.class);
        AtomicInteger materialized = new AtomicInteger();
        AtomicReference<String> materializeThread = new AtomicReference<>();
        when(state.findMaterializationTargets(anyInt()))
                .thenReturn(List.of(new MaterializationTarget("tenant-1",
                        "session-1")));
        doAnswer(invocation -> {
            materialized.incrementAndGet();
            materializeThread.set(Thread.currentThread().getName());
            return null;
        }).when(state).materializeNextBatch(eq("tenant-1"), eq("session-1"),
                anyInt());
        DefaultPoolHog.parked = new CountDownLatch(1);
        DefaultPoolHog.release = new CountDownLatch(1);
        var context = new AnnotationConfigApplicationContext();
        context.register(SchedulingHarness.class,
                TaskSchedulingAutoConfiguration.class,
                ManagedArtifactConfiguration.class);
        context.registerBean(ManagedAgentProperties.class,
                ManagedAgentProperties::new);
        context.registerBean(HarnessRules.class, SdkHarnessRules::new);
        context.registerBean("materializer", MessageMaterializer.class,
                () -> new MessageMaterializer(state));
        context.registerBean("defaultPoolHog", DefaultPoolHog.class,
                DefaultPoolHog::new);
        try {
            context.refresh();
            assertThat(DefaultPoolHog.parked.await(5, TimeUnit.SECONDS))
                    .isTrue();
            int before = materialized.get();
            Thread.sleep(500);
            // Sample while the hog still parks the shared pool: reading
            // after the release races with the freed thread running the
            // overdue pass.
            int after = materialized.get();
            DefaultPoolHog.release.countDown();
            assertThat(after).isGreaterThan(before);
            // The qualifier is the pool's only discriminating property:
            // every sibling dedicated scheduler is poolSize(1) too, so a
            // retargeted @Qualifier leaves the count assertion green.
            assertThat(materializeThread.get())
                    .startsWith("message-materialize-");
        } finally {
            DefaultPoolHog.release.countDown();
            context.close();
        }
    }

    static class DefaultPoolHog {
        static volatile CountDownLatch parked;
        static volatile CountDownLatch release;

        @org.springframework.scheduling.annotation.Scheduled(
                fixedDelay = 50)
        void hog() throws InterruptedException {
            parked.countDown();
            release.await(30, TimeUnit.SECONDS);
        }
    }
}
