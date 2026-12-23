package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** Two Java replicas, each with its own tenant rotation, claiming from one MySQL backlog. */
@Execution(ExecutionMode.SAME_THREAD)
class HarnessTenantRotationMySqlIT {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final JsonNode CAPABILITIES = new ObjectMapper().createObjectNode().put("v", 1);

    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    private JdbcTemplate jdbc;
    private HarnessWorkPoll first;
    private HarnessWorkPoll second;

    @BeforeEach
    void setup() {
        DataSource source = database.initializedSource();
        jdbc = new JdbcTemplate(source);
        first = replica(source);
        second = replica(source);
        // The busy tenant's whole backlog is older than the small tenant's two requests.
        for (int demand = 1; demand <= 30; demand++) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_claim_requested_at,"
                    + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', ?, 1, 1)",
                    demand <= 28 ? "busy" : "small", (demand <= 28 ? "busy-" : "small-") + demand, demand);
        }
    }

    @AfterEach
    void stop() {
        first.shutdown();
        second.shutdown();
    }

    @Test
    void racingReplicasClaimEachSessionOnceAndEachSoonReachesTheSmallTenant() throws Exception {
        var start = new CountDownLatch(1);
        try (var pollers = Executors.newFixedThreadPool(2)) {
            var one = pollers.submit(() -> drain(first, "b", start));
            var two = pollers.submit(() -> drain(second, "c", start));
            start.countDown();
            List<String> byFirst = one.get(60, TimeUnit.SECONDS);
            List<String> bySecond = two.get(60, TimeUnit.SECONDS);

            assertThat(Stream.concat(byFirst.stream(), bySecond.stream()).toList())
                    .hasSize(30).doesNotHaveDuplicates().contains("small-29", "small-30");
            // Each replica alternates while both tenants wait, so neither puts a small request after its fourth claim.
            for (List<String> claims : List.of(byFirst, bySecond)) {
                assertThat(claims.stream().skip(4)).allMatch(session -> session.startsWith("busy-"));
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE harness_placement_epoch = 1",
                Integer.class)).isEqualTo(30);
    }

    @Test
    void anotherReplicaPicksUpALostClaimAheadOfTheBacklog() throws Exception {
        assertThat(claimed(first, "b")).containsExactly("busy-1");
        assertThat(claimed(first, "b")).containsExactly("small-29");
        // The process behind both claims dies before it acts, and its reservations run out.
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE harness_owner_boot_id = 'boot-b'");

        // The other replica has served nobody yet, so it starts with the oldest demand.
        assertThat(claimed(second, "c")).containsExactly("busy-1");
        assertThat(claimed(second, "c")).containsExactly("small-29");
        assertThat(jdbc.queryForList("SELECT harness_placement_epoch FROM ma_session"
                + " WHERE harness_owner_boot_id = 'boot-c'", Long.class)).containsExactly(2L, 2L);
    }

    private static List<String> drain(HarnessWorkPoll replica, String process, CountDownLatch start) throws Exception {
        start.await();
        List<String> claims = new ArrayList<>();
        for (List<String> next = claimed(replica, process); !next.isEmpty(); next = claimed(replica, process)) {
            claims.addAll(next);
        }
        return claims;
    }

    /** One slot frees at a time, and the poll does not wait for later demand. */
    private static List<String> claimed(HarnessWorkPoll replica, String process) throws Exception {
        return replica.poll("test-token", new HarnessWorkPoll.Poll("pod-" + process, "boot-" + process, DIGEST,
                FEATURES, 1, 0, CAPABILITIES)).get(30, TimeUnit.SECONDS).claims().stream()
                .map(HarnessWorkPoll.ClaimOffer::sessionId).toList();
    }

    private static HarnessWorkPoll replica(DataSource source) {
        var transactions = new TransactionInterceptor();
        transactions.setTransactionManager(new DataSourceTransactionManager(source));
        transactions.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        var placements = new ProxyFactory(new JdbcHarnessPlacementStore(new JdbcTemplate(source)));
        placements.addAdvice(transactions);
        var harness = mock(HarnessConnector.class);
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.servesClaim(any(), any())).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        return new HarnessWorkPoll((HarnessPlacementStore) placements.getProxy(), mock(HarnessRequestStore.class),
                mock(HarnessBootLeaseStore.class), harness, properties);
    }
}
