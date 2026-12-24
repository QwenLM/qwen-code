package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Key;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementCreator;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.SqlProvider;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

public class HarnessRequestStoreTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String PREPARE = "/internal/hosted-harness/v1/managed-packages/linked/prepare";
    JdbcTemplate jdbc;
    TransactionTemplate tx;
    private JdbcHarnessPlacementStore placements;
    JdbcHarnessRequestStore requests;
    private JdbcHarnessRequestStore otherReplica;
    private DataSource source;

    protected DataSource source() {
        var h2 = new JdbcDataSource();
        h2.setURL("jdbc:h2:mem:harness-request-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(h2);
        return h2;
    }

    @BeforeEach
    void setup() {
        source = source();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        requests = new JdbcHarnessRequestStore(jdbc);
        otherReplica = new JdbcHarnessRequestStore(new ManagedSchemaJdbcTemplate(source));
        session(SESSION);
    }

    @Test
    void oneReadFindsTheWaitedItemsStillOpenAndAnotherTheBootsWithPendingItems() throws Exception {
        session("other");
        var owner = assign(SESSION, "pod-a", "boot-a");
        var other = assign("other", "pod-b", "boot-b");
        tx.execute(status -> requests.enqueue(owner, "delivered", exchange("/session/session/a"), 60_000));
        assertThat(deliver(requests, "boot-a")).hasSize(1);
        tx.execute(status -> requests.enqueue(owner, "pending", exchange("/session/session/b"), 60_000));
        tx.execute(status -> requests.enqueue(owner, "closed", exchange("/session/session/c"), 60_000));
        close("closed");
        tx.execute(status -> requests.enqueue(other, "answered", exchange("/session/other/d"), 60_000));
        assertThat(deliver(requests, "boot-b")).hasSize(1);
        assertThat(reply(requests, "answered", "boot-b", new Reply(200, Map.of(), null))).isTrue();

        tx.execute(status -> requests.enqueueUnaddressed("other-tenant", "unaddressed", exchange(PREPARE), 60_000));

        assertThat(requests.findOpen(List.of(new Key(TENANT, "delivered"), new Key(TENANT, "pending"),
                new Key(TENANT, "closed"), new Key(TENANT, "answered"), new Key(TENANT, "missing"),
                new Key(TENANT, "unaddressed"), new Key("other-tenant", "pending"),
                new Key("other-tenant", "unaddressed"))))
                .containsExactlyInAnyOrder(new Key(TENANT, "delivered"), new Key(TENANT, "pending"),
                        new Key("other-tenant", "unaddressed"));
        assertThat(requests.findOpen(List.of())).isEmpty();
        assertThat(requests.findPendingBoots(List.of("boot-a", "boot-b", "boot-c"), List.of())).containsExactly("boot-a");
        assertThat(requests.findPendingBoots(List.of(), List.of())).isEmpty();

        assertThat(deliver(requests, "boot-a")).hasSize(1);
        tx.execute(status -> requests.enqueue(owner, "lapsing", exchange("/session/session/e"), 1));
        Thread.sleep(20);
        // Past its deadline, an item is never delivered, so it wakes no poll.
        assertThat(requests.findPendingBoots(List.of("boot-a"), List.of())).isEmpty();
    }

    @Test
    void polledReadsRunWithoutATransaction() {
        var trace = new StoreLockTrace(source);
        var proxied = AgentLockContractTest.transactional(
                new JdbcHarnessRequestStore(new ManagedSchemaJdbcTemplate(trace)), trace);
        assertThat(proxied.findPendingBoots(List.of("boot-a"), List.of())).isEmpty();
        assertThat(proxied.hasPendingUnaddressed()).isFalse();
        assertThat(proxied.find(TENANT, "missing")).isNull();
        assertThat(proxied.remainingMillis(TENANT, "missing")).isZero();
        assertThat(proxied.findOpen(List.of(new Key(TENANT, "missing")))).isEmpty();
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN)
                .filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED).hasSize(5)
                .allMatch(StoreLockTrace.Event::autoCommit);
    }

    @Test
    void oneWorkPollTakesAHundredItemsOfABacklogInOrder() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        List<String> queued = IntStream.rangeClosed(1, 101).mapToObj(index -> "request-" + index).toList();
        tx.executeWithoutResult(status -> queued.forEach(
                id -> requests.enqueue(owner, id, exchange("/session/session/" + id), 60_000)));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        String digest = "sha256:" + "a".repeat(64);
        properties.getHarness().setCapabilityDigest(digest);
        var work = new HarnessWorkPoll(mock(HarnessPlacementStore.class),
                AgentLockContractTest.transactional(requests, source), mock(HarnessBootLeaseStore.class),
                mock(HarnessConnector.class), properties);
        var poll = new HarnessWorkPoll.Poll("pod-a", "boot-a", digest, List.of("work-pull/1",
                "harness-pool-owner/1", "harness-instance-lifecycle/1", "holder-channel/1", "event-ingest/1",
                "first-placement/1"), 0, 20_000, JsonNodeFactory.instance.objectNode().put("v", 1));
        try {
            assertThat(work.poll("test-token", poll).get(10, TimeUnit.SECONDS).requests())
                    .extracting(HarnessWorkPoll.RequestItem::requestId).isEqualTo(queued.subList(0, 100));
            assertThat(work.poll("test-token", poll).get(10, TimeUnit.SECONDS).requests())
                    .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-101");
        } finally {
            ReflectionTestUtils.invokeMethod(work, "shutdown");
        }
    }

    @Test
    void anotherReplicaDeliversTheItemOnceAndAcceptsOnlyTheHolderBootsFirstReply() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var queued = tx.execute(status -> requests.enqueue(owner, "request-1", exchange("/session/session/decision"), 60_000));
        assertThat(queued.deadline()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(requests.find(TENANT, "request-1")).isEqualTo(new Outcome(State.PENDING, false, null));

        assertThat(deliver(otherReplica, "boot-b")).isEmpty();
        List<Request> delivered = deliver(otherReplica, "boot-a");
        assertThat(delivered).singleElement().satisfies(request -> {
            assertThat(request.tenantId()).isEqualTo(TENANT);
            assertThat(request.sessionId()).isEqualTo(SESSION);
            assertThat(request.requestId()).isEqualTo("request-1");
            assertThat(request.placementEpoch()).isEqualTo(owner.epoch());
            assertThat(request.deadline()).isEqualTo(deliveredAt("request-1") + 60_000);
            assertThat(request.exchange().method()).isEqualTo("POST");
            assertThat(request.exchange().path()).isEqualTo("/session/session/decision");
            assertThat(request.exchange().headers()).isEqualTo(Map.of("Content-Type", "application/json"));
            assertThat(request.exchange().body()).isEqualTo(bytes("{\"decision\":\"approve\"}"));
        });
        assertThat(deliver(requests, "boot-a")).isEmpty();

        var reply = new Reply(202, Map.of("X-Qwen-Boot-Id", "boot-a"), bytes("{\"accepted\":true}"));
        assertThat(reply(otherReplica, "request-1", "boot-b", reply)).isFalse();
        assertThat(reply(otherReplica, "request-1", "boot-a", reply)).isTrue();
        assertThat(reply(otherReplica, "request-1", "boot-a", new Reply(500, Map.of(), null))).isFalse();

        Outcome answered = requests.find(TENANT, "request-1");
        assertThat(answered.state()).isEqualTo(State.ANSWERED);
        assertThat(answered.delivered()).isTrue();
        assertThat(answered.reply().status()).isEqualTo(202);
        assertThat(answered.reply().headers()).isEqualTo(Map.of("X-Qwen-Boot-Id", "boot-a"));
        assertThat(answered.reply().body()).isEqualTo(bytes("{\"accepted\":true}"));
        assertThat(close("request-1").state()).isEqualTo(State.ANSWERED);
        assertThat(requests.find("other-tenant", "request-1")).isNull();
    }

    @Test
    void concurrentPollsOfOneBootReceiveEveryItemExactlyOnce() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (int i = 0; i < 20; i++) {
            String id = "request-" + i;
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, exchange("/session/session/relay"), 60_000));
        }
        var start = new CountDownLatch(1);
        List<Future<List<Request>>> polls = new ArrayList<>();
        try (var executor = Executors.newFixedThreadPool(2)) {
            for (var replica : List.of(requests, otherReplica)) {
                polls.add(executor.submit(() -> {
                    start.await(5, TimeUnit.SECONDS);
                    return deliver(replica, "boot-a");
                }));
            }
            start.countDown();
            List<String> received = new ArrayList<>();
            for (var poll : polls) {
                poll.get(30, TimeUnit.SECONDS).forEach(request -> received.add(request.requestId()));
            }
            assertThat(received).hasSize(20).doesNotHaveDuplicates();
        }
        assertThat(deliver(requests, "boot-a")).isEmpty();
    }

    @Test
    void deliveryStaysWithinTheBodyBudgetAndTakesBackWhatAPollCouldNotCarry() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("first", "second", "third")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id,
                    new Exchange("POST", "/relay", Map.of(), new byte[10]), 60_000));
        }
        assertThat(deliver(requests, "boot-a", 100, 0)).extracting(Request::requestId).containsExactly("first");
        var carried = deliver(requests, "boot-a", 100, 15);
        assertThat(carried).extracting(Request::requestId).containsExactly("second");

        tx.executeWithoutResult(status -> requests.undeliver("boot-other", carried));
        assertThat(requests.find(TENANT, "second").state()).isEqualTo(State.DELIVERED);
        tx.executeWithoutResult(status -> requests.undeliver("boot-a", carried));
        assertThat(requests.find(TENANT, "second")).isEqualTo(new Outcome(State.PENDING, false, null));
        var again = deliver(requests, "boot-a", 100, 20);
        assertThat(again).extracting(Request::requestId).containsExactly("second", "third");
        assertThat(again.getFirst().exchange().body()).hasSize(10);

        assertThat(close("third").state()).isEqualTo(State.EXPIRED);
        tx.executeWithoutResult(status -> requests.undeliver("boot-a", again));
        assertThat(requests.find(TENANT, "second")).isEqualTo(new Outcome(State.PENDING, false, null));
        assertThat(requests.find(TENANT, "third")).isEqualTo(new Outcome(State.EXPIRED, true, null));
    }

    @Test
    void aPollWithTurnSlotsTakesEverythingElseFirstAndAtMostThatManyTurnStarts() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("prompt-1", "cancel", "prompt-2", "status", "prompt-3")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id,
                    exchange(id.startsWith("prompt") ? "/session/session/prompt" : "/session/session/" + id),
                    60_000));
        }
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request WHERE is_turn_start = 1 ORDER BY id",
                String.class)).containsExactly("prompt-1", "prompt-2", "prompt-3");

        // Older prompts wait while the poll has no free slot; the rest still leaves.
        assertThat(deliverWithTurnSlots("boot-a", 32, 16L << 20, 0)).extracting(Request::requestId)
                .containsExactly("cancel", "status");
        assertThat(deliverWithTurnSlots("boot-a", 32, 16L << 20, 0)).isEmpty();
        assertThat(deliverWithTurnSlots("boot-a", 32, 16L << 20, 2)).extracting(Request::requestId)
                .containsExactly("prompt-1", "prompt-2");
        assertThat(deliverWithTurnSlots("boot-a", 32, 16L << 20, 2)).extracting(Request::requestId)
                .containsExactly("prompt-3");
    }

    @Test
    void turnStartsFollowOnlyWhatFitsInTheLimitAndBodyBudget() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("prompt", "first", "second")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, new Exchange("POST",
                    id.equals("prompt") ? "/session/session/prompt" : "/session/session/" + id, Map.of(),
                    new byte[10]), 60_000));
        }
        // An item left behind by the body budget or the limit keeps the Turn start behind it.
        assertThat(deliverWithTurnSlots("boot-a", 32, 15, 5)).extracting(Request::requestId)
                .containsExactly("first");
        assertThat(deliverWithTurnSlots("boot-a", 1, 16L << 20, 5)).extracting(Request::requestId)
                .containsExactly("second");
        assertThat(deliverWithTurnSlots("boot-a", 32, 16L << 20, 5)).extracting(Request::requestId)
                .containsExactly("prompt");
    }

    @Test
    void turnStartsShareTheBodyBudgetWithWhatThePollAlreadyTook() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("first", "prompt-1", "prompt-2")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, new Exchange("POST",
                    id.startsWith("prompt") ? "/session/session/prompt" : "/session/session/" + id, Map.of(),
                    new byte[10]), 60_000));
        }
        // The other work's 10 bytes count against the Turn starts too, so only one more fits in 25.
        assertThat(deliverWithTurnSlots("boot-a", 32, 25, 5)).extracting(Request::requestId)
                .containsExactly("first", "prompt-1");
    }

    @Test
    void deliveryReadsAllClaimedBodiesInOneBatchAndPreservesOrder() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var statements = new ArrayList<String>();
        var observed = new JdbcHarnessRequestStore(new ManagedSchemaJdbcTemplate(source) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                if (creator instanceof SqlProvider provider && provider.getSql() != null) {
                    statements.add(provider.getSql());
                }
                return super.query(creator, setter, extractor);
            }

            @Override
            protected int update(PreparedStatementCreator creator, PreparedStatementSetter setter) {
                if (creator instanceof SqlProvider provider && provider.getSql() != null) {
                    statements.add(provider.getSql());
                }
                return super.update(creator, setter);
            }
        });

        for (String id : List.of("prompt-1", "cancel-1", "prompt-2", "cancel-2")) {
            String path = id.startsWith("prompt") ? "/session/session/prompt" : "/session/session/" + id;
            tx.executeWithoutResult(status -> requests.enqueue(owner, id,
                    new Exchange("POST", path, Map.of("X-Item", id), bytes("{\"id\":\"" + id + "\"}")), 60_000));
        }
        statements.clear();
        var mixed = tx.execute(status -> observed.deliver("boot-a", 32, 16L << 20, 5));
        assertThat(mixed).extracting(Request::requestId)
                .containsExactly("cancel-1", "cancel-2", "prompt-1", "prompt-2");
        for (Request request : mixed) {
            assertThat(request.exchange().headers()).containsEntry("X-Item", request.requestId());
            assertThat(request.exchange().body()).isEqualTo(bytes("{\"id\":\"" + request.requestId() + "\"}"));
        }
        assertThat(statements).filteredOn(sql -> sql.startsWith("UPDATE ma_harness_request SET state = 'DELIVERED'"))
                .hasSize(4);
        assertThat(statements).filteredOn(sql -> sql.contains("headers_json, body FROM ma_harness_request"))
                .hasSize(1);

        // Empty delivery issues no batch body read.
        statements.clear();
        var empty = tx.execute(status -> observed.deliver("boot-a", 32, 16L << 20, 5));
        assertThat(empty).isEmpty();
        assertThat(statements).filteredOn(sql -> sql.contains("headers_json, body FROM ma_harness_request"))
                .isEmpty();

        // Body-budget truncation with a null body still reads only the claimed items in one batch.
        tx.executeWithoutResult(status -> requests.enqueue(owner, "empty-body",
                new Exchange("POST", "/session/session/a", Map.of(), null), 60_000));
        tx.executeWithoutResult(status -> requests.enqueue(owner, "fits",
                new Exchange("POST", "/session/session/b", Map.of(), new byte[10]), 60_000));
        tx.executeWithoutResult(status -> requests.enqueue(owner, "over-budget",
                new Exchange("POST", "/session/session/c", Map.of(), new byte[10]), 60_000));
        statements.clear();
        var bounded = tx.execute(status -> observed.deliver("boot-a", 32, 15, null));
        assertThat(bounded).extracting(Request::requestId).containsExactly("empty-body", "fits");
        assertThat(bounded.getFirst().exchange().body()).isNull();
        assertThat(bounded.get(1).exchange().body()).hasSize(10);
        assertThat(statements).filteredOn(sql -> sql.contains("headers_json, body FROM ma_harness_request"))
                .hasSize(1);
        assertThat(requests.find(TENANT, "over-budget").state()).isEqualTo(State.PENDING);

        // Unaddressed delivery batches its body read across all claimed items too.
        for (String id : List.of("prep-1", "prep-2", "prep-3")) {
            tx.executeWithoutResult(status -> requests.enqueueUnaddressed(TENANT, id,
                    new Exchange("POST", PREPARE, Map.of(), bytes("{\"prep\":\"" + id + "\"}")), 60_000));
        }
        statements.clear();
        var unaddressed = tx.execute(status -> observed.deliverUnaddressed("boot-b", 8));
        assertThat(unaddressed).extracting(Request::requestId).containsExactly("prep-1", "prep-2", "prep-3");
        assertThat(statements).filteredOn(sql -> sql.startsWith("UPDATE ma_harness_request SET state = 'DELIVERED'"))
                .hasSize(3);
        assertThat(statements).filteredOn(sql -> sql.contains("headers_json, body FROM ma_harness_request"))
                .hasSize(1);
    }

    @Test
    void aBootWithoutFreeTurnSlotsHasPendingWorkOnlyBesidesItsTurnStarts() {
        session("other");
        var a = assign(SESSION, "pod-a", "boot-a");
        var b = assign("other", "pod-b", "boot-b");
        tx.executeWithoutResult(status -> requests.enqueue(a, "prompt-a", exchange("/session/session/prompt"),
                60_000));
        tx.executeWithoutResult(status -> requests.enqueue(b, "prompt-b", exchange("/session/other/prompt"), 60_000));
        tx.executeWithoutResult(status -> requests.enqueue(b, "cancel-b", exchange("/session/other/cancel"), 60_000));

        assertThat(requests.findPendingBoots(List.of("boot-a", "boot-b"), List.of()))
                .containsExactlyInAnyOrder("boot-a", "boot-b");
        assertThat(requests.findPendingBoots(List.of("boot-a", "boot-b"), List.of("boot-a", "boot-b")))
                .containsExactly("boot-b");
        assertThat(requests.findPendingBoots(List.of("boot-a", "boot-b"), List.of("boot-b")))
                .containsExactlyInAnyOrder("boot-a", "boot-b");
    }

    @Test
    void claimExpiresTheOlderHolderItemsAndKeepsTheirDeliveryVisible() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "delivered", exchange("/session/session/decision"), 60_000));
        tx.executeWithoutResult(status -> requests.enqueue(owner, "undelivered", exchange("/session/session/relay"), 60_000));
        assertThat(deliver(requests, "boot-a", 1)).extracting(Request::requestId).containsExactly("delivered");

        var successor = tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b").placement());

        assertThat(requests.find(TENANT, "delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(requests.find(TENANT, "undelivered")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(deliver(requests, "boot-a")).isEmpty();
        assertThat(reply(requests, "delivered", "boot-a", new Reply(200, Map.of(), null))).isFalse();
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "late", exchange("/late"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");

        tx.executeWithoutResult(status -> requests.enqueue(successor, "next", exchange("/session/session/relay"), 60_000));
        assertThat(deliver(requests, "boot-b")).extracting(Request::requestId).containsExactly("next");
        assertThat(reply(requests, "next", "boot-b", new Reply(200, Map.of(), null))).isTrue();
    }

    @Test
    void anEnqueueRacingAClaimWaitsForItAndIsRefused() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<String>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            tx.executeWithoutResult(status -> {
                placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b");
                pending.set(executor.submit(() -> {
                    started.countDown();
                    try {
                        tx.executeWithoutResult(inner ->
                                requests.enqueue(owner, "racing", exchange("/session/session/relay"), 60_000));
                        return "queued";
                    } catch (ManagedAgentException refused) {
                        return refused.getCode();
                    }
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                    Thread.sleep(200);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                assertThat(pending.get().isDone()).isFalse();
            });
            assertThat(pending.get().get(10, TimeUnit.SECONDS)).isEqualTo("harness_placement_changed");
        }
        assertThat(requests.find(TENANT, "racing")).isNull();
    }

    @Test
    void enqueueFollowsOnlyTheCurrentUnreleasedPlacement() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var otherBoot = new Placement(TENANT, SESSION, null, "pod-a", "boot-other", owner.epoch(), "ACTIVE");
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(otherBoot, "request", exchange("/x"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "request", exchange("/x"), 0)))
                .isInstanceOf(IllegalArgumentException.class);

        jdbc.update("UPDATE ma_session SET harness_placement_state = 'QUIESCING' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        tx.executeWithoutResult(status -> requests.enqueue(owner, "draining", exchange("/session/session/cancel"), 60_000));
        assertThat(deliver(requests, "boot-a")).extracting(Request::requestId).containsExactly("draining");

        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "released", exchange("/x"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_released");
    }

    @Test
    void enqueueRefusesALapsedOrAbandonedClaimReservationAndAdmitsALiveOrConsumedOne() {
        var first = assign(SESSION, "pod-a", "boot-a");
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, first, "pod-b", "boot-b")).placement();
        tx.executeWithoutResult(status -> requests.enqueue(claim, "live-reservation", exchange("/load"), 60_000));
        assertThat(requests.find(TENANT, "live-reservation")).isEqualTo(new Outcome(State.PENDING, false, null));

        assertThat(Boolean.TRUE.equals(tx.execute(status -> placements.abandonClaim(TENANT, SESSION,
                "pod-b", "boot-b", claim.epoch())))).isTrue();
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(claim, "after-abandon", exchange("/load"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_released");
        assertThat(requests.find(TENANT, "after-abandon")).isNull();

        var second = tx.execute(status -> placements.claim(TENANT, SESSION, claim, "pod-c", "boot-c")).placement();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(second, "lapsed", exchange("/load"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_released");
        assertThat(requests.find(TENANT, "lapsed")).isNull();

        // NULL means writer acquisition consumed the claim, so channel requests are admitted again.
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = NULL WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        tx.executeWithoutResult(status -> requests.enqueue(second, "consumed", exchange("/prompt"), 60_000));
        assertThat(requests.find(TENANT, "consumed")).isEqualTo(new Outcome(State.PENDING, false, null));
    }

    @Test
    void anEnqueueRacingAnAbandonWaitsForItAndIsRefused() throws Exception {
        var first = assign(SESSION, "pod-a", "boot-a");
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, first, "pod-b", "boot-b")).placement();
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<String>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            tx.executeWithoutResult(status -> {
                assertThat(placements.abandonClaim(TENANT, SESSION, "pod-b", "boot-b", claim.epoch())).isTrue();
                pending.set(executor.submit(() -> {
                    started.countDown();
                    try {
                        tx.executeWithoutResult(inner ->
                                requests.enqueue(claim, "racing-abandon", exchange("/session/session/load"), 60_000));
                        return "queued";
                    } catch (ManagedAgentException refused) {
                        return refused.getCode();
                    }
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                    Thread.sleep(200);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                assertThat(pending.get().isDone()).isFalse();
            });
            assertThat(pending.get().get(10, TimeUnit.SECONDS)).isEqualTo("harness_placement_released");
        }
        assertThat(requests.find(TENANT, "racing-abandon")).isNull();
    }

    @Test
    void theDeadlineEndsDeliveryAndRepliesAndCloseSeparatesUndeliveredItems() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("delivered", "undelivered", "closed-early")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, exchange("/session/session/relay"), 60_000));
        }
        assertThat(close("closed-early")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(deliver(requests, "boot-a", 1)).extracting(Request::requestId).containsExactly("delivered");

        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE tenant_id = ?",
                JdbcHarnessPlacementStore.now(jdbc) - 1_000, TENANT);
        assertThat(requests.remainingMillis(TENANT, "delivered")).isNegative();
        assertThat(requests.remainingMillis(TENANT, "gone")).isZero();
        assertThat(deliver(requests, "boot-a")).isEmpty();
        assertThat(reply(requests, "delivered", "boot-a", new Reply(200, Map.of(), null))).isFalse();
        assertThat(close("delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(close("undelivered")).isEqualTo(new Outcome(State.EXPIRED, false, null));
    }

    @Test
    void deliveryGivesTheHolderItsWholeTimeoutHoweverLongTheItemQueued() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "late", exchange("/session/session/prompt"), 60_000));
        // Most of the caller's timeout passed in the queue.
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id = 'late'",
                JdbcHarnessPlacementStore.now(jdbc) + 300);

        assertThat(deliver(requests, "boot-a")).singleElement()
                .satisfies(request -> assertThat(request.deadline()).isEqualTo(deliveredAt("late") + 60_000));
        assertThat(requests.remainingMillis(TENANT, "late")).isBetween(50_000L, 60_000L);
        Thread.sleep(400);
        assertThat(reply(requests, "late", "boot-a", new Reply(202, Map.of(), null))).isTrue();
        assertThat(requests.find(TENANT, "late").state()).isEqualTo(State.ANSWERED);
    }

    @Test
    void aWaitingCallerRestartsOnlyAPendingSessionItemStillWithinItsDeadline() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "delivered", exchange("/session/session/a"), 60_000));
        assertThat(deliver(requests, "boot-a")).hasSize(1);
        long delivered = deadline("delivered");
        for (String id : List.of("pending", "closed")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, exchange("/session/session/b"), 60_000));
        }
        close("closed");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "lapsed", exchange("/session/session/c"), 1));
        tx.executeWithoutResult(status -> requests.enqueueUnaddressed(TENANT, "prep", exchange(PREPARE), 60_000));
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id = 'pending'", now + 300);
        Thread.sleep(20);

        assertThat(extendQueued("pending")).isTrue();
        assertThat(deadline("pending")).isGreaterThanOrEqualTo(now + 60_000);
        assertThat(requests.find(TENANT, "pending")).isEqualTo(new Outcome(State.PENDING, false, null));
        for (String refused : List.of("delivered", "closed", "lapsed", "prep", "missing")) {
            assertThat(extendQueued(refused)).as(refused).isFalse();
        }
        assertThat(deadline("delivered")).isEqualTo(delivered);
        assertThat(deliver(requests, "boot-a")).extracting(Request::requestId).containsExactly("pending");
    }

    @Test
    void sweepDeletesItemsOnlyOnceTheirRetentionHasPassed() {
        session("second");
        var first = assign(SESSION, "pod-a", "boot-a");
        var second = assign("second", "pod-a", "boot-a");
        for (var placement : List.of(first, second)) {
            for (String suffix : List.of("-old", "-recent")) {
                String id = placement.sessionId() + suffix;
                tx.executeWithoutResult(status -> requests.enqueue(placement, id, exchange("/relay"), 60_000));
            }
        }
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id LIKE '%-old'",
                now - JdbcHarnessRequestStore.RETENTION_MILLIS - 1_000);
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id LIKE '%-recent'", now - 1_000);

        assertThat(sweep()).isEqualTo(2);
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request ORDER BY request_id", String.class))
                .containsExactly("second-recent", "session-recent");
        assertThat(sweep()).isZero();
    }

    @Test
    void unaddressedWorkGoesToOnePollerAndBackToEveryPollerWhenItsReplyNeverLeft() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.execute(status -> requests.enqueue(owner, "addressed", exchange("/session/session/a"), 60_000));
        var queued = tx.execute(status -> requests.enqueueUnaddressed(TENANT, "prep-1", exchange(PREPARE), 60_000));
        assertThat(queued.sessionId()).isNull();
        assertThat(requests.hasPendingUnaddressed()).isTrue();
        // A holder's own delivery never carries Session-free work, and Session-free work never wakes a holder.
        assertThat(deliver(requests, "boot-a")).extracting(Request::requestId).containsExactly("addressed");
        assertThat(requests.findPendingBoots(List.of("boot-b", "boot-c"), List.of())).isEmpty();

        List<Request> delivered = deliverUnaddressed(otherReplica, "boot-b");
        assertThat(delivered).singleElement().satisfies(request -> {
            assertThat(request.tenantId()).isEqualTo(TENANT);
            assertThat(request.sessionId()).isNull();
            assertThat(request.requestId()).isEqualTo("prep-1");
            assertThat(request.placementEpoch()).isZero();
            assertThat(request.deadline()).isEqualTo(queued.deadline());
            assertThat(request.exchange().path()).isEqualTo(PREPARE);
            assertThat(request.exchange().body()).isEqualTo(bytes("{\"decision\":\"approve\"}"));
        });
        assertThat(deliverUnaddressed(requests, "boot-c")).isEmpty();
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        assertThat(requests.find(TENANT, "prep-1")).isEqualTo(new Outcome(State.DELIVERED, true, null));

        // The poll that took it ended before replying, so any poller may take it again.
        tx.executeWithoutResult(status -> requests.undeliver("boot-b", delivered));
        assertThat(requests.find(TENANT, "prep-1")).isEqualTo(new Outcome(State.PENDING, false, null));
        assertThat(deliverUnaddressed(requests, "boot-c")).extracting(Request::requestId).containsExactly("prep-1");

        var reply = new Reply(201, Map.of(), bytes("{\"packageDigest\":\"d\"}"));
        assertThat(reply(requests, "prep-1", "boot-b", reply)).isFalse();
        assertThat(reply(otherReplica, "prep-1", "boot-c", reply)).isTrue();
        assertThat(requests.find(TENANT, "prep-1").state()).isEqualTo(State.ANSWERED);
    }

    @Test
    void unaddressedWorkPastItsDeadlineOrClosedIsNeverDeliveredAndIsSwept() throws Exception {
        tx.execute(status -> requests.enqueueUnaddressed(TENANT, "lapsing", exchange(PREPARE), 1));
        Thread.sleep(20);
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        assertThat(deliverUnaddressed(requests, "boot-b")).isEmpty();
        tx.execute(status -> requests.enqueueUnaddressed(TENANT, "closed", exchange(PREPARE), 60_000));
        assertThat(close("closed")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(deliverUnaddressed(requests, "boot-b")).isEmpty();

        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.execute(status -> requests.enqueue(owner, "addressed", exchange("/relay"), 60_000));
        jdbc.update("UPDATE ma_harness_request SET deadline = ?",
                JdbcHarnessPlacementStore.now(jdbc) - JdbcHarnessRequestStore.RETENTION_MILLIS - 1_000);
        assertThat(sweep()).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    @Test
    void aSessionItemAlwaysNamesItsHolder() {
        String insert = "INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                + " holder_boot_id, method, path, headers_json, state, deadline, gmt_create, gmt_modified)"
                + " VALUES (?, ?, ?, 1, ?, 'POST', '/relay', '{}', 'PENDING', 1, 1, 1)";
        assertThatThrownBy(() -> jdbc.update(insert, TENANT, SESSION, "no-holder", null))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThat(jdbc.update(insert, TENANT, SESSION, "holder", "boot-a")).isEqualTo(1);
    }

    @Test
    void permanentRetirementDeletesOnlyTheRetiredSessionsItems() {
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("retiring", "kept")) {
            tx.executeWithoutResult(status -> new ExtensionRecordJournal(sessions, TENANT, "workspace", session).open());
            for (int i = 0; i < 3; i++) {
                jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                        + " holder_boot_id, method, path, headers_json, state, deadline, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 1, 'boot-a', 'POST', '/relay', '{}', 'PENDING', 1, 1, 1)",
                        TENANT, session, session + "-" + i);
            }
        }
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, "retiring");
        boolean deleted = true;
        for (int round = 0; round < 100 && deleted; round++) {
            deleted = Boolean.TRUE.equals(tx.execute(status ->
                    ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, TENANT, "retiring", 2)));
        }
        assertThat(deleted).isFalse();
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request ORDER BY request_id", String.class))
                .containsExactly("kept-0", "kept-1", "kept-2");
    }

    void session(String session) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
    }

    Placement assign(String session, String instance, String boot) {
        placements.recordDemand(TENANT, session);
        Placement placement = tx.execute(status -> placements.claim(TENANT, session,
                new Placement(TENANT, session, null, null, null, 0, "ACTIVE"), instance, boot).placement());
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = NULL WHERE tenant_id = ? AND session_id = ?",
                TENANT, session);
        return placement;
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot) {
        return deliver(store, boot, 100);
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot, int limit) {
        return deliver(store, boot, limit, 16L << 20);
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot, int limit, long maxBodyBytes) {
        return tx.execute(status -> store.deliver(boot, limit, maxBodyBytes, null));
    }

    private List<Request> deliverWithTurnSlots(String boot, int limit, long maxBodyBytes, int turnSlots) {
        return tx.execute(status -> requests.deliver(boot, limit, maxBodyBytes, turnSlots));
    }

    private List<Request> deliverUnaddressed(JdbcHarnessRequestStore store, String boot) {
        return tx.execute(status -> store.deliverUnaddressed(boot, 8));
    }

    private Outcome close(String requestId) {
        return tx.execute(status -> requests.close(TENANT, requestId));
    }

    private boolean extendQueued(String requestId) {
        return Boolean.TRUE.equals(tx.execute(status -> requests.extendQueued(TENANT, requestId)));
    }

    private long deadline(String requestId) {
        return jdbc.queryForObject("SELECT deadline FROM ma_harness_request WHERE request_id = ?", Long.class,
                requestId);
    }

    private long deliveredAt(String requestId) {
        return jdbc.queryForObject("SELECT delivered_at FROM ma_harness_request WHERE request_id = ?", Long.class,
                requestId);
    }

    private int sweep() {
        return tx.execute(status -> requests.sweep(100));
    }

    private boolean reply(JdbcHarnessRequestStore store, String requestId, String boot, Reply reply) {
        return Boolean.TRUE.equals(tx.execute(status -> store.reply(TENANT, requestId, boot, reply)));
    }

    static Exchange exchange(String path) {
        return new Exchange("POST", path, Map.of("Content-Type", "application/json"),
                bytes("{\"decision\":\"approve\"}"));
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }
}
