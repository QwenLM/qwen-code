package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessWorkPollBootLeaseTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode CAPABILITIES = JSON.createObjectNode().put("v", 1);

    private final HarnessBootLeaseStore boots = mock(HarnessBootLeaseStore.class);
    private HarnessWorkPoll work;

    @BeforeEach
    void setup() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(mock(HarnessPlacementStore.class), mock(HarnessRequestStore.class), boots,
                mock(HarnessConnector.class), properties);
    }

    @AfterEach
    void stop() {
        work.shutdown();
    }

    @Test
    void aBootLeasePollerRenewsAtMostOncePerWindowAndLearnsItsEpoch() throws Exception {
        when(boots.renew("boot-b", "pod-b")).thenReturn(4L);
        List<String> features = Stream.concat(FEATURES.stream(), Stream.of("boot-lease/1")).toList();

        var first = work.poll("test-token", poll(features)).get(5, TimeUnit.SECONDS);
        var second = work.poll("test-token", poll(features)).get(5, TimeUnit.SECONDS);

        assertThat(first.bootLeaseEpoch()).isEqualTo(4L);
        assertThat(second.bootLeaseEpoch()).isEqualTo(4L);
        verify(boots, times(1)).renew("boot-b", "pod-b");
        assertThat(JSON.readTree(JSON.writeValueAsString(first)).path("bootLeaseEpoch").asLong()).isEqualTo(4L);
    }

    @Test
    void aPollerWithoutBootLeasesWritesNoLeaseAndIsToldNoEpoch() throws Exception {
        var reply = work.poll("test-token", poll(FEATURES)).get(5, TimeUnit.SECONDS);

        assertThat(reply.bootLeaseEpoch()).isNull();
        assertThat(JSON.readTree(JSON.writeValueAsString(reply)).has("bootLeaseEpoch")).isFalse();
        verifyNoInteractions(boots);
    }

    // A write skipped inside the window hides no lapse, and a boot that keeps polling never lets its own
    // lease lapse: per design §4.2, the 60 s boot lease covers the skip window plus two idle polls and
    // retry backoff, so the skip window plus two longest polls must stay strictly below the boot lease.
    @Test
    void theRenewalWindowAndTheLongestPollFitInsideTheBootLease() {
        assertThat(TimeUnit.NANOSECONDS.toMillis(HarnessWorkPoll.BOOT_RENEW_NANOS)
                + 2 * HarnessWorkPoll.MAX_WAIT_MILLIS)
                .isLessThan(JdbcHarnessBootLeaseStore.BOOT_LEASE_MILLIS);
    }

    private static HarnessWorkPoll.Poll poll(List<String> features) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, 0, CAPABILITIES);
    }
}
