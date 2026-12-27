package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingGroup;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingPhase;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingSlowCall;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class SessionComponentTimingCollectorTest {
    @Test
    void mapsAll21TargetSpansToFiveFixedGroupsAndIgnoresOtherSpans() {
        Map<String, String> expected = Map.ofEntries(
                Map.entry("managed_agent.turn.claim_wait", "harness"),
                Map.entry("managed_agent.harness.exchange", "harness"),
                Map.entry("managed_agent.runtime.provision", "runtime_worker"),
                Map.entry("managed_agent.runtime.worker_call", "runtime_worker"),
                Map.entry("managed_agent.runtime.ssh.resolve_endpoint", "runtime_worker"),
                Map.entry("managed_agent.runtime.observation_pull", "runtime_worker"),
                Map.entry("managed_agent.package.prepare", "runtime_worker"),
                Map.entry("managed_agent.child_workspace.git", "runtime_worker"),
                Map.entry("managed_agent.session_store.commit", "session_store"),
                Map.entry("managed_agent.artifact.read", "session_store"),
                Map.entry("managed_agent.publication.upload", "session_store"),
                Map.entry("managed_agent.publication.verify", "session_store"),
                Map.entry("managed_agent.client_files.relay", "client_files"),
                Map.entry("managed_agent.event_transport.publish", "event_dispatch"),
                Map.entry("managed_agent.event_transport.consume", "event_dispatch"),
                Map.entry("managed_agent.turn.admit", "event_dispatch"),
                Map.entry("managed_agent.turn.dispatch", "event_dispatch"),
                Map.entry("managed_agent.turn.wake", "event_dispatch"),
                Map.entry("managed_agent.turn.recover", "event_dispatch"),
                Map.entry("managed_agent.side_query.execute", "event_dispatch"),
                Map.entry("managed_agent.operation.execute", "event_dispatch"));

        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        long ts = 1_700_000_000_000L;
        for (Map.Entry<String, String> entry : expected.entrySet()) {
            assertThat(SessionComponentTimingCollector.groupForSpan(entry.getKey()))
                    .isEqualTo(entry.getValue());
            collector.record(sample("tenant-a", "session-1", entry.getKey(), ts, 10L, false, Map.of()));
            ts += 10L;
        }
        collector.record(sample("tenant-a", "session-1", "http.server", ts, 50L, false, Map.of()));
        collector.record(sample("tenant-a", "session-1", "managed_agent.runtime.attest", ts, 50L, false, Map.of()));

        var snapshot = collector.snapshot("tenant-a", "session-1");
        assertThat(snapshot.recorded()).isTrue();
        assertThat(snapshot.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("harness", "runtime_worker", "session_store", "client_files", "event_dispatch");
        assertThat(snapshot.groups()).extracting(WebShellComponentTimingGroup::count)
                .containsExactly(2L, 6L, 4L, 1L, 8L);
    }

    @Test
    void isolatesSessionsByTenantAndSessionId() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        collector.record(sample("tenant-a", "shared-session", "managed_agent.turn.admit",
                1000L, 40L, false, Map.of()));
        collector.record(sample("tenant-b", "shared-session", "managed_agent.harness.exchange",
                2000L, 90L, true, Map.of("execution_ms", 85L)));

        var snapA = collector.snapshot("tenant-a", "shared-session");
        var snapB = collector.snapshot("tenant-b", "shared-session");
        var snapMissing = collector.snapshot("tenant-c", "shared-session");

        assertThat(snapA.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("event_dispatch");
        assertThat(snapA.groups().getFirst().errorCount()).isZero();
        assertThat(snapB.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("harness");
        assertThat(snapB.groups().getFirst().errorCount()).isEqualTo(1L);
        assertThat(snapMissing.recorded()).isFalse();
        assertThat(snapMissing.groups()).isEmpty();
    }

    @Test
    void boundsSamplesPerSessionAndMaintainsTopSlowCallsOrder() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        collector.record(sample("t1", "s1", "managed_agent.harness.exchange",
                1_000L, 5_000L, false, Map.of("enqueue_ms", 10L, "queue_wait_ms", 90L, "execution_ms", 4_900L)));
        for (int i = 1; i <= 205; i++) {
            long duration = (i == 100 || i == 150) ? 750L : i;
            collector.record(sample("t1", "s1", "managed_agent.runtime.worker_call",
                    1_000L + i * 10L, duration, i % 50 == 0,
                    Map.of("prepare_ms", 1L, "dns_ms", 2L, "connect_ms", 3L)));
        }

        assertThat(collector.retainedSampleCount("t1", "s1")).isEqualTo(200);
        var snapshot = collector.snapshot("t1", "s1");
        assertThat(snapshot.truncated()).isTrue();
        assertThat(snapshot.capturedSince()).isEqualTo(1_000L);
        assertThat(snapshot.slowCalls()).hasSize(20);
        assertThat(snapshot.slowCalls().get(0).durationMs()).isEqualTo(5_000L);
        assertThat(snapshot.slowCalls().get(1).durationMs()).isEqualTo(750L);
        assertThat(snapshot.slowCalls().get(1).startedAt()).isEqualTo(1_000L + 150 * 10L);
        assertThat(snapshot.slowCalls().get(2).durationMs()).isEqualTo(750L);
        assertThat(snapshot.slowCalls().get(2).startedAt()).isEqualTo(1_000L + 100 * 10L);

        List<WebShellComponentTimingSlowCall> calls = snapshot.slowCalls();
        for (int i = 1; i < calls.size(); i++) {
            WebShellComponentTimingSlowCall prev = calls.get(i - 1);
            WebShellComponentTimingSlowCall curr = calls.get(i);
            assertThat(prev.durationMs() > curr.durationMs()
                    || (prev.durationMs() == curr.durationMs() && prev.startedAt() >= curr.startedAt()))
                    .isTrue();
        }

        WebShellComponentTimingGroup runtimeGroup = snapshot.groups().stream()
                .filter(g -> "runtime_worker".equals(g.id()))
                .findFirst()
                .orElseThrow();
        assertThat(runtimeGroup.phases()).extracting(WebShellComponentTimingPhase::key)
                .containsExactly("prepare_ms", "dns_ms", "connect_ms");
    }

    @Test
    void evictsLeastRecentlyUsedSessionWhenCapacityExceeded() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector(3, 10, 5);
        collector.record(sample("t", "s1", "managed_agent.turn.admit", 100L, 10L, false, Map.of()));
        collector.record(sample("t", "s2", "managed_agent.turn.admit", 200L, 10L, false, Map.of()));
        collector.record(sample("t", "s3", "managed_agent.turn.admit", 300L, 10L, false, Map.of()));
        assertThat(collector.snapshot("t", "s1").recorded()).isTrue();

        collector.record(sample("t", "s4", "managed_agent.turn.admit", 400L, 10L, false, Map.of()));

        assertThat(collector.trackedSessionCount()).isEqualTo(3);
        assertThat(collector.snapshot("t", "s2").recorded()).isFalse();
        assertThat(collector.snapshot("t", "s1").recorded()).isTrue();
        assertThat(collector.snapshot("t", "s3").recorded()).isTrue();
        assertThat(collector.snapshot("t", "s4").recorded()).isTrue();
    }

    @Test
    void concurrentWritesStayBoundedAndThreadSafe() throws Exception {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector(32, 200, 20);
        int threads = 8;
        int perThread = 60;
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            for (int t = 0; t < threads; t++) {
                int worker = t;
                pool.submit(() -> {
                    try {
                        start.await();
                        for (int i = 0; i < perThread; i++) {
                            collector.record(sample("tenant", "session-" + (worker % 2),
                                    "managed_agent.runtime.worker_call",
                                    10_000L + i, 5L + (i % 25), false, Map.of("dns_ms", 1L)));
                        }
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            pool.shutdownNow();
        }

        var snap0 = collector.snapshot("tenant", "session-0");
        var snap1 = collector.snapshot("tenant", "session-1");
        assertThat(snap0.groups().getFirst().count()).isEqualTo(4L * perThread);
        assertThat(snap1.groups().getFirst().count()).isEqualTo(4L * perThread);
        assertThat(snap0.truncated()).isTrue();
        assertThat(snap0.slowCalls()).hasSize(20);
        assertThat(collector.retainedSampleCount("tenant", "session-0")).isEqualTo(200);
    }

    private static SessionComponentTimingCollector.Sample sample(
            String tenant, String session, String spanName, long startedAt,
            long durationMs, boolean error, Map<String, Long> phases) {
        return new SessionComponentTimingCollector.Sample(
                tenant, session, "turn-1", spanName, "/internal/route",
                startedAt, startedAt + durationMs, durationMs,
                error ? "error" : "ok", error, null, phases);
    }
}
