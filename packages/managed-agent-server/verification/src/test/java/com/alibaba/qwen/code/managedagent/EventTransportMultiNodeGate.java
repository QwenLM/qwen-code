package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapters.event.WakeBootstrapLanes;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.event.EventTransportNodeMain;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.rocketmq.client.apis.ClientConfiguration;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.awaitility.Awaitility;
import org.awaitility.core.ConditionFactory;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInfo;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * The MQ3 deployment fault matrix (design
 * 2026-10-14-managed-agent-event-transport-mq3): two control-plane nodes,
 * each the whole application in its own JVM with its own packaged Hosted
 * Harness, share one MySQL database and one RocketMQ 5.5 LiteTopic cluster,
 * and the §8 faults are injected into the processes themselves — a node
 * halted at a named point, a broker frozen, a clock moved, the flag turned
 * off. Each node appends what it decided to an evidence file; the gate
 * asserts on that, on SQL and on the public API, never on a node's say-so
 * alone.
 *
 * <p>Run by the {@code event-transport-multi-node-gates} profile against
 * {@code scripts/rocketmq-lite-broker.sh start}, a MySQL 8.4 server and the
 * bundled CLI; every coordinate arrives as a system property and a missing
 * one fails the gate rather than skipping it — only the clock-skew row is
 * skipped without libfaketime, and CI's report check fails on that skip.
 * The rows' timeouts add up to less than the profile's fork timeout. The
 * broker must be this run's
 * alone: the nodes join the server's default groups and the oracle reads
 * the gate group, so a second run against it would split their lite topics.
 */
public class EventTransportMultiNodeGate {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOKEN = "mq3-harness-token";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String MODEL = "mq3-fixture-model";
    private static final String WORKSPACE = "mq3-workspace";
    private static final String ORACLE_GROUP = "qwen-transport-gate-oracle";
    private static final String BOOTSTRAP_LITE_TOPIC = "qwen-wake-bootstrap";
    // Short leases so a crashed node's hold lapses within a row.
    private static final String WRITER_LEASE = "6s";
    private static final Duration SETTLE = Duration.ofSeconds(90);
    private static final Duration DELIVERY = Duration.ofSeconds(60);
    // A wake a crashed member held unacknowledged moves to another member
    // only once the broker expires the dead client (about two minutes by
    // default), and its lite topic's later messages wait behind it.
    private static final Duration REDELIVERY = Duration.ofMinutes(4);

    private static IsolatedManagedSchemaMySqlTestDatabase database;
    private static String databaseUrl;
    private static JdbcTemplate jdbc;
    private static HttpServer model;
    private static ExecutorService modelThreads;
    private static final AtomicInteger MODEL_CALLS = new AtomicInteger();
    private static ClientServiceProvider provider;
    private static Producer injector;
    private static LitePushConsumer oracle;
    // Every body the oracle group sees, on the bootstrap lane and on each
    // Session lane a row watches.
    private static final List<String> SEEN = new CopyOnWriteArrayList<>();
    private static final HttpClient HTTP = HttpClient.newHttpClient();
    // Child processes and a frozen proxy outlive a killed gate JVM unless
    // this JVM cleans them up on its way out.
    private static final List<Process> STARTED = new CopyOnWriteArrayList<>();
    private static volatile long frozenProxy;
    private static boolean schemaReady;

    private final List<Node> nodes = new ArrayList<>();
    private Path caseRoot;
    private Path shared;
    private String tenant;

    @BeforeAll
    public static void startSharedServices() throws Exception {
        for (String name : List.of("mysql.url", "mysql.user", "qwen.cli.entry",
                "qwen.gate.rocketmq.endpoints", "qwen.gate.rocketmq.topic",
                "qwen.gate.rocketmq.work-dir")) {
            if (System.getProperty(name, "").isBlank()) {
                throw new IllegalStateException(name + " is unset: run the"
                        + " event-transport-multi-node-gates profile against a"
                        + " MySQL 8.4 server, the bundled CLI and"
                        + " scripts/rocketmq-lite-broker.sh start");
            }
        }
        assertThat(Path.of(System.getProperty("qwen.cli.entry"))).as(
                "Build and bundle the packaged CLI first").isRegularFile();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            long frozen = frozenProxy;
            if (frozen != 0) {
                ProcessHandle.of(frozen).ifPresent(ignored -> {
                    try {
                        new ProcessBuilder("kill", "-CONT", Long.toString(frozen))
                                .start().waitFor(5, TimeUnit.SECONDS);
                    } catch (Exception unsignalled) {
                        // The broker script's stop still ends it.
                    }
                });
            }
            for (Process process : STARTED) {
                process.descendants().forEach(ProcessHandle::destroyForcibly);
                process.destroyForcibly();
            }
        }));
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        databaseUrl = ((DriverManagerDataSource) database.source()).getUrl();
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        modelThreads = Executors.newCachedThreadPool();
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        model.setExecutor(modelThreads);
        model.createContext("/v1/chat/completions", EventTransportMultiNodeGate::reply);
        model.start();
        provider = ClientServiceProvider.loadService();
        ClientConfiguration client = ClientConfiguration.newBuilder()
                .setEndpoints(endpoints()).build();
        injector = provider.newProducerBuilder().setClientConfiguration(client)
                .setTopics(topic()).build();
        oracle = provider.newLitePushConsumerBuilder().setClientConfiguration(client)
                .setConsumerGroup(ORACLE_GROUP).bindTopic(topic())
                .setMessageListener(message -> {
                    ByteBuffer view = message.getBody().duplicate();
                    byte[] bytes = new byte[view.remaining()];
                    view.get(bytes);
                    SEEN.add(new String(bytes, StandardCharsets.UTF_8));
                    return ConsumeResult.SUCCESS;
                }).build();
        for (String shard : WakeBootstrapLanes.liteTopics(
                BOOTSTRAP_LITE_TOPIC, WakeBootstrapLanes.DEFAULT_SHARDS)) {
            oracle.subscribeLite(shard);
        }
    }

    @AfterAll
    public static void stopSharedServices() throws Exception {
        if (oracle != null) {
            oracle.close();
        }
        if (injector != null) {
            injector.close();
        }
        if (model != null) {
            model.stop(0);
            modelThreads.shutdownNow();
        }
        if (database != null) {
            database.close();
        }
    }

    @BeforeEach
    public void prepareCase(TestInfo test) throws IOException {
        tenant = UUID.randomUUID().toString();
        caseRoot = Path.of("target", "mq3-multi-node",
                test.getTestMethod().orElseThrow().getName()).toAbsolutePath();
        deleteRecursively(caseRoot);
        shared = Files.createDirectories(caseRoot.resolve("shared"));
        Files.createDirectories(shared.resolve("fired"));
    }

    @AfterEach
    public void stopNodes() throws InterruptedException {
        if (!nodes.isEmpty()) {
            // Let acknowledgements leave first: a node killed holding an
            // unacknowledged message holds its lite topic for the broker's
            // client expiry, and the next row would wait behind it.
            Thread.sleep(2_000);
        }
        for (Node node : nodes) {
            node.crash();
        }
        nodes.clear();
    }

    // --- rows ---

    /**
     * §8 duplicate, reorder and redelivery after a lost acknowledgement, with both nodes in the
     * shared bootstrap group: a Session's committed wakes, re-sent to the lane after its writer
     * lapsed — the newer one twice, then the older — activate it once, through a real Harness load.
     * The load is held until every copy is decided, so each refusal is the claim watermark's, never
     * a live writer's. Which node a copy lands on is the broker's choice; the concurrent claim race
     * itself is pinned at the SQL level (EventTransportConsumerSqlTest).
     */
    @Test
    @Timeout(240)
    public void wakesDeliveredAgainActivateTheSessionOnce() throws Exception {
        // The second node joins after the Turns: any node's dispatcher may
        // claim a fresh Turn, and the row needs a's Harness to hold the
        // Session it then frees.
        Node a = node("a").start(true);
        String session = createSession(a);
        turn(a, session, "MQ3_FIRST");
        turn(a, session, "MQ3_SECOND");
        assertThat(writerId(session)).isEqualTo(a.bootId);
        Node b = node("b").start(true);
        List<ManagedEventEnvelope> wakes = committedWakes(session, 2);
        // Live writer: each wake the two Turns committed was owned, on the
        // bootstrap lane and on the owner's lane alike.
        await().atMost(DELIVERY).untilAsserted(() -> assertThat(since(Map.of(), "wake",
                session, a, b).stream().map(line -> line.path("sequence").asLong()))
                .contains(wakes.get(0).sequence(), wakes.get(1).sequence()));
        assertThat(outcomes(since(Map.of(), "wake", session, a, b))).containsOnly("OWNED");
        freeSession(a, session);
        Node a2 = node("a2");
        // Either control plane can dispatch to the same Harness in pull mode.
        a2.sessionStoreNode = b;
        a2.start(true);
        long generation = writerGeneration(session);
        Map<Node, Integer> base = baseline("wake", session, b, a2);
        arm("hold-load", session);

        inject(wakes.get(1));
        inject(wakes.get(1));
        inject(wakes.get(0));

        await().atMost(DELIVERY).untilAsserted(() ->
                assertThat(since(base, "wake", session, b, a2)).hasSize(3));
        assertThat(outcomes(since(base, "wake", session, b, a2)))
                .containsExactlyInAnyOrder("SCHEDULED", "DUPLICATE", "DUPLICATE");
        assertThat(wakeWatermark(session)).isEqualTo(wakes.get(1).sequence());
        assertThat(writerGeneration(session)).isEqualTo(generation);
        release(session);
        await().atMost(SETTLE).untilAsserted(() ->
                assertThat(outcomes(since(Map.of(), "load", session, b, a2)))
                        .containsExactly("ACTIVATED"));
        assertThat(writerGeneration(session)).isEqualTo(generation + 1);
        assertThat(writerId(session)).isIn(b.bootId, a2.bootId);
        // Nothing more is coming: the copies were all consumed.
        Thread.sleep(5_000);
        assertThat(since(base, "wake", session, b, a2)).hasSize(3);
        assertThat(writerGeneration(session)).isEqualTo(generation + 1);
    }

    /**
     * §8 consumer crash before processing (#14251): the node the broker hands
     * the wake to halts before it reads anything, so nothing is claimed or
     * acknowledged; the broker re-dispatches that shard to the other member of
     * the shared bootstrap group once the dead client expires, while an
     * unrelated Session on a different bootstrap shard activates on the
     * survivor right away without waiting for that expiry.
     */
    @Test
    @Timeout(360)
    public void
            aWakeWhoseReceiverCrashesBeforeProcessingActivatesOnTheOtherNode() throws Exception {
        Node a = node("a").start(true);
        String session = createSession(a);
        String candidate = createSession(a);
        while (bootstrapLiteTopicFor(candidate).equals(bootstrapLiteTopicFor(session))) {
            candidate = createSession(a);
        }
        String unrelated = candidate;
        turn(a, session, "MQ3_FIRST");
        turn(a, unrelated, "MQ3_UNRELATED_FIRST");
        assertThat(writerId(session)).isEqualTo(a.bootId);
        assertThat(writerId(unrelated)).isEqualTo(a.bootId);
        Node b = node("b").start(true);
        ManagedEventEnvelope wake = committedWakes(session, 1).getFirst();
        ManagedEventEnvelope unrelatedWake = committedWakes(unrelated, 1).getFirst();
        // Wait for both initial OWNED wakes to be acknowledged before killing a,
        // so killing a does not stall either shard ahead of the test fault.
        await().atMost(DELIVERY).untilAsserted(() -> {
            assertThat(since(Map.of(), "wake", session, a, b)).isNotEmpty();
            assertThat(since(Map.of(), "wake", unrelated, a, b)).isNotEmpty();
        });
        Thread.sleep(2_000);
        freeSessions(a, session, unrelated);
        Node a2 = node("a2").start(true);
        long generation = writerGeneration(session);
        long unrelatedGeneration = writerGeneration(unrelated);
        Map<Node, Integer> wakesBefore = baseline("wake", session, b, a2);
        Map<Node, Integer> loadsBefore = baseline("load", session, b, a2);
        Map<Node, Integer> unrelatedWakesBefore = baseline("wake", unrelated, b, a2);
        Map<Node, Integer> unrelatedLoadsBefore = baseline("load", unrelated, b, a2);
        arm("halt-on-receive", session);

        inject(wake);

        Node halted = awaitHalt(b, a2);
        Node survivor = halted == b ? a2 : b;
        halted.crash();
        assertThat(lines(halted, "halt")).singleElement().satisfies(line ->
                assertThat(line.path("rule").asText()).isEqualTo("halt-on-receive"));
        assertThat(since(wakesBefore, "wake", session, halted)).isEmpty();
        assertThat(wakeWatermark(session)).isNull();

        // #14251: while the crashed node's shard waits on dead-client expiry,
        // an unrelated Session on another shard activates immediately.
        long unrelatedInjectedAt = System.currentTimeMillis();
        inject(unrelatedWake);
        await().atMost(DELIVERY).untilAsserted(() -> {
            assertThat(outcomes(since(unrelatedLoadsBefore, "load", unrelated, survivor)))
                    .containsExactly("ACTIVATED");
            assertThat(outcomes(since(unrelatedWakesBefore, "wake", unrelated, survivor)))
                    .containsExactly("SCHEDULED");
        });
        long unrelatedActivatedMillis = since(unrelatedWakesBefore, "wake", unrelated, survivor)
                .getFirst().path("at").asLong() - unrelatedInjectedAt;
        assertThat(wakeWatermark(unrelated)).isEqualTo(unrelatedWake.sequence());
        assertThat(writerGeneration(unrelated)).isEqualTo(unrelatedGeneration + 1);
        assertThat(writerId(unrelated)).isEqualTo(survivor.bootId);

        await().atMost(REDELIVERY).untilAsserted(() -> {
            assertThat(outcomes(since(loadsBefore, "load", session, survivor)))
                    .containsExactly("ACTIVATED");
            assertThat(outcomes(since(wakesBefore, "wake", session, survivor)))
                    .containsExactly("SCHEDULED");
        });
        recordRedelivery(session, halted, since(wakesBefore, "wake", session, survivor),
                unrelated, unrelatedActivatedMillis);
        assertThat(wakeWatermark(session)).isEqualTo(wake.sequence());
        assertThat(writerGeneration(session)).isEqualTo(generation + 1);
        assertThat(writerId(session)).isEqualTo(survivor.bootId);
    }

    /**
     * §8 consumer crash after a local effect, before the acknowledgement: the receiver claims the
     * wake and halts before its listener returns. The redelivery reaches the other node and is
     * refused on the watermark, so the Session is never loaded twice for one wake, and new input
     * still runs on the survivor through its Turn. (That a claim never blocks a later wake is
     * pinned at the SQL level, EventTransportConsumerSqlTest.)
     */
    @Test
    @Timeout(360)
    public void aWakeWhoseReceiverCrashesAfterClaimingItIsNotLoadedTwice()
            throws Exception {
        Node a = node("a").start(true);
        String session = createSession(a);
        turn(a, session, "MQ3_FIRST");
        assertThat(writerId(session)).isEqualTo(a.bootId);
        Node b = node("b").start(true);
        ManagedEventEnvelope wake = committedWakes(session, 1).getFirst();
        freeSession(a, session);
        Node a2 = node("a2").start(true);
        long generation = writerGeneration(session);
        Map<Node, Integer> wakesBefore = baseline("wake", session, b, a2);
        Map<Node, Integer> loadsBefore = baseline("load", session, b, a2);
        arm("halt-after-claim", session);

        inject(wake);

        Node halted = awaitHalt(b, a2);
        Node survivor = halted == b ? a2 : b;
        halted.crash();
        assertThat(outcomes(since(wakesBefore, "wake", session, halted)))
                .containsExactly("SCHEDULED");
        assertThat(lines(halted, "halt")).singleElement().satisfies(line ->
                assertThat(line.path("rule").asText()).isEqualTo("halt-after-claim"));
        assertThat(wakeWatermark(session)).isEqualTo(wake.sequence());
        // The unacknowledged copy moves to the survivor and is refused there.
        await().atMost(REDELIVERY).untilAsserted(() ->
                assertThat(outcomes(since(wakesBefore, "wake", session, survivor)))
                        .containsExactly("DUPLICATE"));
        recordRedelivery(session, halted, since(wakesBefore, "wake", session, survivor));
        Thread.sleep(3_000);
        assertThat(since(loadsBefore, "load", session, survivor)).isEmpty();
        assertThat(writerGeneration(session)).isEqualTo(generation);

        turn(survivor, session, "MQ3_AFTER_CLAIM");
        assertThat(writerGeneration(session)).isEqualTo(generation + 1);
        assertThat(writerId(session)).isEqualTo(survivor.bootId);
    }

    /**
     * §8 producer crash between the SQL commit and the publish, on the journal wire: the node whose
     * Harness commits the Turn's input halts after the commit and before its wake reaches the
     * broker. The wake is committed, never sent on either lane and never claimed; the Turn
     * dispatcher — that input's own ledger — picks the Turn up on the other node once the dead
     * node's leases lapse and settles it there, once.
     */
    @Test
    @Timeout(240)
    public void aWakeLostWithItsProducerLeavesTheTurnToItsLedger()
            throws Exception {
        Node a = node("a").start(true);
        Node b = node("b").start(true);
        String session = createSession(a);
        watch(session);
        arm("halt-on-journal-wake", session);

        inputToANodeThatMayHalt(a, session, "MQ3_LOST_WAKE");

        Node halted = awaitHalt(a, b);
        Node survivor = halted == a ? b : a;
        long lost = lines(halted, "halt").getFirst().path("wakes").get(0).asLong();
        // A whole node is gone, its Harness with it.
        halted.crash();
        assertThat(journalWakes(session)).as("the committed wakes").contains(lost);
        await().atMost(SETTLE).pollInterval(Duration.ofMillis(500)).until(() ->
                !terminalTurns(survivor, session).isEmpty());
        Thread.sleep(5_000);
        List<String> terminal = terminalTurns(survivor, session);
        assertThat(terminal).hasSize(1);
        assertThat(sentWakes(session)).doesNotContain(lost);
        assertThat(wakeWatermark(session)).isNull();
        Files.writeString(caseRoot.resolve("settled.json"), JSON.writeValueAsString(
                Map.of("haltedNode", halted.name, "lostWake", lost,
                        "terminal", terminal.getFirst())));
    }

    /**
     * §8 producer crash between the SQL commit and the publish, on the public wire: the node
     * recording a Turn's last batch — the one carrying {@code turn.completed} — halts after
     * committing it and before handing it to the broker. No later notice of the Session follows, so
     * only the scheduled materialization pass, on the other node, can project that batch: the
     * committed events are served with no gap, the projection covers them, and the items carry the
     * input and the reply.
     */
    @Test
    @Timeout(240)
    public void publicEventsLostWithTheirProducerAreStillServedFromSql()
            throws Exception {
        Node a = node("a").start(true);
        Node b = node("b").start(true);
        String session = createSession(a);
        arm("halt-on-public-terminal", session);

        input(a, session, "MQ3_LOST_NOTICE");

        Node halted = awaitHalt(a, b);
        Node survivor = halted == a ? b : a;
        halted.crash();
        JsonNode halt = lines(halted, "halt").getFirst();
        // The batch the dead node committed, not one a re-run would write.
        JsonNode completed = null;
        for (JsonNode event : events(survivor, session)) {
            if (halt.path("eventId").asText().equals(event.path("event_id").asText())) {
                completed = event;
            }
        }
        assertThat(completed).as("the committed turn.completed").isNotNull();
        assertThat(completed.path("type").asText()).isEqualTo("turn.completed");
        assertThat(completedTurns(survivor, session)).isEqualTo(1);
        List<Long> sequences = new ArrayList<>();
        for (JsonNode event : events(survivor, session)) {
            sequences.add(event.path("sequence").asLong());
        }
        for (int index = 0; index < sequences.size(); index++) {
            assertThat(sequences.get(index)).as("public event %s", index).isEqualTo(index + 1L);
        }
        assertThat(stream(session, "last_sequence")).isEqualTo(sequences.getLast());
        await().atMost(DELIVERY).untilAsserted(() -> assertThat(stream(session,
                "covered_sequence")).isEqualTo(stream(session, "last_sequence")));
        String items = api(survivor, "GET", "/v1/agents/sessions/" + session + "/items",
                null, null, 200).toString();
        assertThat(items).contains("MQ3_LOST_NOTICE").contains("MQ3_REPLY_");
    }

    /**
     * §8 broker short outage: the proxy every client talks to is frozen while a Turn runs. The Turn
     * completes, both hand-offs on the committing thread stay bounded — the broker is never on the
     * commit path — and once the proxy is back the transport carries the next Turn's wake.
     */
    @Test
    @Timeout(240)
    public void aShortBrokerOutageNeverReachesTheCommitPath() throws Exception {
        Node a = node("a").start(true);
        Node b = node("b");
        // Both dispatchers can load the same resident Harness session across Turns.
        b.sessionStoreNode = a;
        b.start(true);
        String session = createSession(a);
        turn(a, session, "MQ3_BEFORE_OUTAGE");
        Map<Node, Integer> journalBefore = baseline("journal-handoff", null, a, b);
        Map<Node, Integer> publicBefore = baseline("public-handoff", null, a, b);

        long started = System.nanoTime();
        try (Frozen proxy = freezeProxy()) {
            turn(a, session, "MQ3_DURING_OUTAGE");
            assertThat(Duration.ofNanos(System.nanoTime() - started))
                    .as("a Turn while the broker is frozen").isLessThan(Duration.ofSeconds(30));
        }
        assertBounded(since(journalBefore, "journal-handoff", null, a, b), "journal");
        assertBounded(since(publicBefore, "public-handoff", null, a, b), "public");

        turn(a, session, "MQ3_AFTER_OUTAGE");
        long next = journalWakes(session).getLast();
        await().atMost(DELIVERY).untilAsserted(() ->
                assertThat(sentWakes(session)).contains(next));
    }

    /**
     * §8 broker long outage (#14249 + #14250): with the proxy frozen past the
     * client's own attempts, a running node buffers failed sends and keeps
     * serving Turns with both hand-offs bounded; a node restarted with the
     * flag on during the outage starts degraded (never refusing startup),
     * serves Turns as the sole surviving node, and buffers envelopes committed
     * while degraded. Once the broker returns, that node re-runs the
     * capability probes, reconnects, flushes the outage-committed wakes onto
     * the bootstrap lane, and — on a subsequent outage while already connected
     * — buffers failed async sends and flushes both wakes and public notices
     * once the proxy resumes.
     */
    @Test
    @Timeout(360)
    public void aLongBrokerOutageStartsDegradedAndReconnectsWithoutRestart() throws Exception {
        Node a = node("a").start(true);
        String session = createSession(a);
        turn(a, session, "MQ3_BEFORE_LONG_OUTAGE");
        assertThat(writerId(session)).isEqualTo(a.bootId);
        // Establish a's writer before b joins: either dispatcher can claim
        // a fresh Turn, but a live writer keeps its journal ownership.
        Node b = node("b").start(true);
        // The surviving node must still own the journal whose failed sends we await.
        assertThat(writerId(session)).isEqualTo(a.bootId);

        long bLogOffsetBeforeOutage;
        String other;
        try (Frozen proxy = freezeProxy()) {
            turn(a, session, "MQ3_DURING_LONG_OUTAGE");
            assertThat(writerId(session)).isEqualTo(a.bootId);
            b.crashSpring();
            Path bLog = b.root.resolve("spring.log");
            bLogOffsetBeforeOutage = Files.exists(bLog) ? Files.size(bLog) : 0L;
            // #14249: restarting with the flag on while the broker is frozen
            // starts degraded instead of failing the Spring context.
            b.startSpring(true);
            assertThat(readLogFrom(bLog, bLogOffsetBeforeOutage))
                    .contains("event-transport broker unreachable");
            // The client's own attempts have run out: failed sends enter the retry buffer (#14250).
            await().atMost(DELIVERY).until(() -> Files.readString(a.root.resolve(
                    "spring.log")).contains("buffered authoritative_journal envelope"));
            Map<Node, Integer> journalBefore = baseline("journal-handoff", null, a);
            Map<Node, Integer> publicBefore = baseline("public-handoff", null, a);
            turn(a, session, "MQ3_DEEP_IN_THE_OUTAGE");
            // A Session nobody holds yet: its first load and subscription
            // happen in the outage.
            String cold = createSession(a);
            long started = System.nanoTime();
            turn(a, cold, "MQ3_COLD_IN_THE_OUTAGE");
            assertThat(Duration.ofNanos(System.nanoTime() - started))
                    .as("a cold Session's first Turn while the broker is frozen")
                    .isLessThan(Duration.ofSeconds(30));
            assertBounded(since(journalBefore, "journal-handoff", null, a), "journal");
            assertBounded(since(publicBefore, "public-handoff", null, a), "public");
            a.crash();
            // b — started flag-on during the outage — is now alone and serves
            // Turns while the proxy is still frozen, with bounded hand-offs.
            Map<Node, Integer> degradedJournalBefore = baseline("journal-handoff", null, b);
            Map<Node, Integer> degradedPublicBefore = baseline("public-handoff", null, b);
            other = createSession(b);
            long degradedStarted = System.nanoTime();
            turn(b, other, "MQ3_DEGRADED_NODE_DURING_OUTAGE");
            assertThat(Duration.ofNanos(System.nanoTime() - degradedStarted))
                    .as("a Turn on a degraded-start node while the broker is frozen")
                    .isLessThan(Duration.ofSeconds(30));
            assertThat(writerId(other)).isEqualTo(b.bootId);
            assertBounded(since(degradedJournalBefore, "journal-handoff", null, b), "journal");
            assertBounded(since(degradedPublicBefore, "public-handoff", null, b), "public");
            await().atMost(DELIVERY).until(() ->
                    readLogFrom(bLog, bLogOffsetBeforeOutage)
                            .contains("buffered authoritative_journal envelope"));
        }

        // Proxy resumed: b reconnects, re-probes, subscribes and flushes the
        // wakes buffered during degraded startup (#14249 + #14250).
        Path bLog = b.root.resolve("spring.log");
        await().atMost(DELIVERY).until(() ->
                readLogFrom(bLog, bLogOffsetBeforeOutage)
                        .contains("event-transport connected to broker"));
        List<Long> degradedWakes = journalWakes(other);
        await().atMost(DELIVERY).untilAsserted(() ->
                assertThat(sentWakes(other)).containsAll(degradedWakes));

        // #14250 connected-node outage probe: freeze while b is already connected
        // past RocketMQ client retries, then verify both buffered wakes and public
        // notices flush once the proxy returns.
        String connectedOutage = createSession(b);
        watch(connectedOutage);
        Set<String> publicIdsBeforeSecondOutage = new HashSet<>();
        for (JsonNode event : events(b, connectedOutage)) {
            publicIdsBeforeSecondOutage.add(event.path("event_id").asText());
        }
        long bLogOffsetBeforeSecondOutage = Files.size(bLog);
        try (Frozen secondOutage = freezeProxy()) {
            Map<Node, Integer> connectedJournalBefore = baseline("journal-handoff", null, b);
            Map<Node, Integer> connectedPublicBefore = baseline("public-handoff", null, b);
            turn(b, connectedOutage, "MQ3_CONNECTED_BUFFER_DURING_OUTAGE");
            assertBounded(since(connectedJournalBefore, "journal-handoff", null, b), "journal");
            assertBounded(since(connectedPublicBefore, "public-handoff", null, b), "public");
            await().atMost(DELIVERY).until(() ->
                    readLogFrom(bLog, bLogOffsetBeforeSecondOutage)
                            .contains("buffered authoritative_journal envelope"));
        }
        List<Long> connectedOutageWakes = journalWakes(connectedOutage);
        List<String> outageTerminalPublicIds = new ArrayList<>();
        for (JsonNode event : events(b, connectedOutage)) {
            String eventId = event.path("event_id").asText();
            if (!publicIdsBeforeSecondOutage.contains(eventId)
                    && "turn.completed".equals(event.path("type").asText())) {
                outageTerminalPublicIds.add(eventId);
            }
        }
        assertThat(outageTerminalPublicIds).isNotEmpty();
        await().atMost(DELIVERY).untilAsserted(() -> {
            assertThat(sentWakes(connectedOutage)).containsAll(connectedOutageWakes);
            assertThat(seenPublicEventIds(connectedOutage)).containsAll(outageTerminalPublicIds);
        });
        assertThat(readLogFrom(bLog, bLogOffsetBeforeSecondOutage))
                .doesNotContain("producer retry buffer full");

        String later = createSession(b);
        turn(b, later, "MQ3_AFTER_LONG_OUTAGE");
        assertThat(writerId(later)).isEqualTo(b.bootId);
        long wake = journalWakes(later).getLast();
        await().atMost(DELIVERY).untilAsserted(() -> {
            assertThat(sentWakes(later)).contains(wake);
            assertThat(since(Map.of(), "wake", later, b).stream()
                    .map(line -> line.path("sequence").asLong())).contains(wake);
        });
        assertThat(since(Map.of(), "journal-handoff", later, b)).isNotEmpty();
    }

    /**
     * §8 flag rollback across the fleet: with every node restarted flag-off, Turns run exactly as
     * before and nothing reaches the broker or the consumers; turned back on, the next Turn's wake
     * is published again and the Session is served as before.
     */
    @Test
    @Timeout(300)
    public void theFleetRollsTheFlagBackAndForth() throws Exception {
        Node a = node("a").start(true);
        Node b = node("b");
        // Either control plane can dispatch to the same Harness in pull mode.
        b.sessionStoreNode = a;
        b.start(true);
        String session = createSession(a);
        watch(session);
        turn(a, session, "MQ3_FLAG_ON");
        long first = journalWakes(session).getLast();
        await().atMost(DELIVERY).untilAsserted(() -> {
            assertThat(sentWakes(session)).contains(first);
            // The watched Session lane carries the public stream too.
            assertThat(seenPublic(session)).isPositive();
        });

        // A rolling restart of whole nodes: a Harness that outlives its
        // control plane keeps attachments the restarted one does not honor.
        for (Node node : List.of(a, b)) {
            node.restart(false);
        }
        int hookedA = hookLines(a);
        int hookedB = hookLines(b);
        int seen = SEEN.size();
        turn(a, session, "MQ3_FLAG_OFF");
        turn(b, session, "MQ3_FLAG_OFF_ON_B");
        Thread.sleep(5_000);
        assertThat(SEEN).as("anything on the Session's or the bootstrap lane").hasSize(seen);
        // Flag off, the hooked beans do not exist at all: a wake sent now
        // waits on the broker, unconsumed.
        ManagedEventEnvelope parked = journalEnvelopes(session).getLast();
        inject(parked);
        Thread.sleep(5_000);
        assertThat(hookLines(a)).isEqualTo(hookedA);
        assertThat(hookLines(b)).isEqualTo(hookedB);

        for (Node node : List.of(a, b)) {
            node.restart(true);
        }
        // Flag on again, the parked wake is consumed.
        await().atMost(DELIVERY).until(() -> since(Map.of(), "wake", session, a, b).stream()
                .anyMatch(line -> line.path("sequence").asLong() == parked.sequence()));
        turn(a, session, "MQ3_FLAG_ON_AGAIN");
        long again = journalWakes(session).getLast();
        await().atMost(DELIVERY).untilAsserted(() ->
                assertThat(sentWakes(session)).contains(again));
        assertThat(completedTurns(a, session)).isEqualTo(4);
    }

    /**
     * §8 stale wake after a re-route: the Session moved from the node that committed a wake to
     * another node, whose Harness now holds its journal. The old wake, delivered again, finds that
     * live writer on whichever node it lands: no claim, no load, the writer unchanged.
     */
    @Test
    @Timeout(240)
    public void aStaleWakeAfterAReRouteIsANoOp() throws Exception {
        Node a = node("a").start(true);
        String session = createSession(a);
        turn(a, session, "MQ3_ON_A");
        assertThat(writerId(session)).isEqualTo(a.bootId);
        Node b = node("b").start(true);
        ManagedEventEnvelope stale = committedWakes(session, 1).getFirst();
        freeSession(a, session);
        // Only b runs the re-routed Turn; a2 joins the lane after it.
        turn(b, session, "MQ3_REROUTED_TO_B");
        assertThat(writerId(session)).isEqualTo(b.bootId);
        Node a2 = node("a2").start(true);
        long generation = writerGeneration(session);
        // Every wake so far met a live writer, and a live writer is never
        // claimed past.
        assertThat(wakeWatermark(session)).isNull();
        Map<Node, Integer> wakesBefore = baseline("wake", session, b, a2);
        Map<Node, Integer> loadsBefore = baseline("load", session, b, a2);

        inject(stale);

        await().atMost(DELIVERY).until(() -> !staleLines(wakesBefore, session, stale,
                b, a2).isEmpty());
        assertThat(outcomes(staleLines(wakesBefore, session, stale, b, a2)))
                .containsOnly("OWNED");
        Thread.sleep(3_000);
        assertThat(since(loadsBefore, "load", session, b, a2)).isEmpty();
        assertThat(wakeWatermark(session)).isNull();
        assertThat(writerGeneration(session)).isEqualTo(generation);
        assertThat(writerId(session)).isEqualTo(b.bootId);
    }

    /**
     * §8 clock skew between Java nodes: the wake decisions read the database clock. A node whose
     * JVM wall clock runs ten minutes ahead still sees another node's live writer as live, and one
     * whose clock runs ten minutes behind still sees a lapsed writer as lapsed and activates the
     * Session. The skew is libfaketime's, on the application JVM (its Harness keeps the host
     * clock), and each skewed node proves it took effect; without libfaketime the row cannot test
     * anything — the wake path reads no Clock bean — and is skipped. The node that holds the
     * Session runs with the flag off, so the skewed node is the only member of the bootstrap lane,
     * and no Turn runs while a skewed node is up: the row was written while the Turn dispatch lease
     * was stamped with the JVM clock, before #14248 moved it to database time.
     */
    @Test
    @Timeout(300)
    public void wakeDecisionsFollowTheDatabaseClockNotTheNode()
            throws Exception {
        assumeTrue(!System.getProperty("qwen.gate.faketime.library", "").isBlank(),
                "the clock-skew row needs libfaketime (qwen.gate.faketime.library)");
        Node a = node("a").start(false);
        String session = createSession(a);
        turn(a, session, "MQ3_HELD_BY_A");
        // Started after the Turn, as the row was written before #14248 moved
        // the Turn dispatch lease to database time.
        Node ahead = node("ahead").skewed(Duration.ofMinutes(10)).start(true);
        ManagedEventEnvelope wake = journalEnvelopes(session).getFirst();
        long generation = writerGeneration(session);

        inject(wake);

        await().atMost(DELIVERY).untilAsserted(() -> assertThat(
                outcomes(since(Map.of(), "wake", session, ahead))).containsExactly("OWNED"));
        assertThat(writerGeneration(session)).isEqualTo(generation);
        assertThat(wakeWatermark(session)).isNull();

        // Let the acknowledgement leave before the node goes: an unacknowledged
        // message would hold the lane for the broker's client expiry.
        Thread.sleep(3_000);
        ahead.crash();
        freeSession(a, session);
        Node behind = node("behind").skewed(Duration.ofMinutes(-10)).start(true);
        inject(wake);
        await().atMost(SETTLE).untilAsserted(() -> {
            assertThat(outcomes(since(Map.of(), "load", session, behind)))
                    .containsExactly("ACTIVATED");
            assertThat(outcomes(since(Map.of(), "wake", session, behind)))
                    .containsExactly("SCHEDULED");
        });
        assertThat(writerId(session)).isEqualTo(behind.bootId);
        assertThat(writerGeneration(session)).isEqualTo(generation + 1);
        // The lease it was granted, and keeps renewing, is live by database time.
        assertThat(leaseLive(session)).isTrue();
        Thread.sleep(4_000);
        assertThat(leaseLive(session)).isTrue();
    }

    /**
     * Awaitility ignores the interrupt a row's {@code @Timeout} sends, so a
     * stalled row would run every await out and the class past its fork:
     * each wait fails fast once the calling thread is interrupted.
     */
    private static ConditionFactory await() {
        Thread caller = Thread.currentThread();
        return Awaitility.await().failFast("the row ran out of time", caller::isInterrupted);
    }

    // --- the public API ---

    private String createSession(Node node) {
        return api(node, "POST", "/v1/agents/sessions", UUID.randomUUID().toString(),
                "{\"agent_id\":\"qwen-code\"}", 202).path("id").asText();
    }

    private void input(Node node, String session, String text) {
        api(node, "POST", "/v1/agents/sessions/" + session + "/events",
                UUID.randomUUID().toString(), "{\"type\":\"agent.session.input.message\","
                        + "\"input\":[{\"type\":\"input_text\",\"text\":\"" + text + "\"}]}",
                202);
    }

    /** Sends an input to a node armed to halt while it handles it. */
    private void inputToANodeThatMayHalt(Node node, String session, String text) {
        try {
            input(node, session, text);
        } catch (UncheckedIOException dropped) {
            // The node halted mid-request; the gate asserts what it committed.
        }
    }

    private List<String> terminalTurns(Node node, String session) {
        List<String> terminal = new ArrayList<>();
        for (JsonNode event : events(node, session)) {
            String type = event.path("type").asText();
            if (List.of("turn.completed", "turn.failed", "turn.cancelled").contains(type)) {
                terminal.add(type);
            }
        }
        return terminal;
    }

    private JsonNode events(Node node, String session) {
        return api(node, "GET", "/v1/agents/sessions/" + session + "/events?limit=1000",
                null, null, 200).path("data");
    }

    /** Sends one input through the node's public API and waits for its Turn. */
    private void turn(Node node, String session, String text) {
        int before = completedTurns(node, session);
        input(node, session, text);
        await().atMost(SETTLE).pollInterval(Duration.ofMillis(200)).until(() ->
                completedTurns(node, session) > before);
    }

    private int completedTurns(Node node, String session) {
        int count = 0;
        for (JsonNode event : events(node, session)) {
            if ("turn.completed".equals(event.path("type").asText())) {
                count++;
            }
        }
        return count;
    }

    private JsonNode api(Node node, String method, String path, String idempotencyKey,
            String body, int expected) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(
                    URI.create("http://127.0.0.1:" + node.springPort + path))
                    .timeout(Duration.ofSeconds(20))
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "mq3-gate")
                    .header("Accept", "application/json")
                    .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofString(body));
            if (body != null) {
                request.header("Content-Type", "application/json");
            }
            if (idempotencyKey != null) {
                request.header("Idempotency-Key", idempotencyKey);
            }
            HttpResponse<String> response = HTTP.send(
                    request.build(), HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s on %s: %s", method, path,
                    node.name, response.body()).isEqualTo(expected);
            return JSON.readTree(response.body());
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(interrupted);
        }
    }

    // --- faults and evidence ---

    private void arm(String rule, String session) throws IOException {
        Files.createDirectories(shared.resolve("faults").resolve(rule));
        Files.createFile(shared.resolve("faults").resolve(rule).resolve(session));
    }

    /** Lets the loads the hold-load fault parked go on. */
    private void release(String session) throws IOException {
        Files.createDirectories(shared.resolve("release"));
        Files.createFile(shared.resolve("release").resolve(session));
    }

    /** Crashes a node outright and waits until its writer lease has lapsed. */
    private void freeSession(Node node, String session) {
        freeSessions(node, session);
    }

    private void freeSessions(Node node, String... sessions) {
        node.crash();
        for (String session : sessions) {
            await().atMost(SETTLE).pollInterval(Duration.ofMillis(250)).until(() ->
                    Boolean.TRUE.equals(jdbc.queryForObject("SELECT writer_lease_until"
                            + " <= " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE"
                            + " tenant_id = ? AND session_id = ? AND head_kind ="
                            + " 'MANAGED_SESSION'", Boolean.class, tenant, session)));
        }
    }

    /** Writes how long the broker took to hand the held wake on, for the record. */
    private void recordRedelivery(String session, Node halted, List<JsonNode> survivorLines)
            throws IOException {
        recordRedelivery(session, halted, survivorLines, null, -1L);
    }

    private void recordRedelivery(String session, Node halted, List<JsonNode> survivorLines,
            String unrelatedSession, long unrelatedActivatedMillis)
            throws IOException {
        long haltedAt = lines(halted, "halt").getFirst().path("at").asLong();
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("session", session);
        record.put("haltedNode", halted.name);
        record.put("survivor", survivorLines.getFirst().path("node").asText());
        record.put("redeliveryMillis",
                survivorLines.getFirst().path("at").asLong() - haltedAt);
        if (unrelatedSession != null) {
            record.put("unrelatedSession", unrelatedSession);
            record.put("unrelatedActivatedMillis", unrelatedActivatedMillis);
        }
        Files.writeString(caseRoot.resolve("redelivery.json"), JSON.writeValueAsString(record));
    }

    private Node awaitHalt(Node... candidates) {
        await().atMost(DELIVERY).until(() -> {
            for (Node candidate : candidates) {
                if (!candidate.spring.isAlive()) {
                    return true;
                }
            }
            return false;
        });
        for (Node candidate : candidates) {
            if (!candidate.spring.isAlive()) {
                assertThat(candidate.spring.exitValue()).as("%s exit status",
                        candidate.name).isEqualTo(EventTransportNodeMain.HALTED);
                return candidate;
            }
        }
        throw new AssertionError("no node halted");
    }

    /** Each node's count of {@code event} lines (for the Session, if named). */
    private static Map<Node, Integer> baseline(String event, String session, Node... sources) {
        Map<Node, Integer> counts = new LinkedHashMap<>();
        for (Node source : sources) {
            counts.put(source, lines(source, event, session).size());
        }
        return counts;
    }

    /** The {@code event} lines each node wrote after its baseline. */
    private static List<JsonNode> since(Map<Node, Integer> baseline, String event,
            String session, Node... sources) {
        List<JsonNode> recent = new ArrayList<>();
        for (Node source : sources) {
            List<JsonNode> all = lines(source, event, session);
            recent.addAll(all.subList(baseline.getOrDefault(source, 0), all.size()));
        }
        return recent;
    }

    private static List<String> outcomes(List<JsonNode> lines) {
        return lines.stream().map(line -> line.path("outcome").asText()).toList();
    }

    private static List<JsonNode> staleLines(Map<Node, Integer> baseline, String session,
            ManagedEventEnvelope stale, Node... sources) {
        return since(baseline, "wake", session, sources).stream()
                .filter(line -> line.path("sequence").asLong() == stale.sequence())
                .toList();
    }

    /** Every line the hooked transport beans wrote: none exist with the flag off. */
    private static int hookLines(Node node) {
        int count = 0;
        for (String event : List.of("journal-handoff", "public-handoff", "wake", "load")) {
            count += lines(node, event, null).size();
        }
        return count;
    }

    /** A wire's hand-offs on the committing thread happened and stayed short. */
    private static void assertBounded(List<JsonNode> handoffs, String wire) {
        assertThat(handoffs).as("%s hand-offs while the broker is frozen", wire).isNotEmpty();
        assertThat(handoffs.stream().mapToLong(line -> line.path("micros").asLong()).max()
                .orElseThrow()).as("%s hand-off on the committing thread (µs)", wire)
                .isLessThan(Duration.ofMillis(250).toNanos() / 1000);
    }

    private static List<JsonNode> lines(Node node, String event) {
        return lines(node, event, null);
    }

    private static List<JsonNode> lines(Node node, String event, String session) {
        List<JsonNode> lines = new ArrayList<>();
        Path evidence = node.root.resolve("evidence.jsonl");
        if (!Files.exists(evidence)) {
            return lines;
        }
        try {
            String text = Files.readString(evidence);
            // The node may be writing: a line without its newline is not yet whole.
            String whole = text.substring(0, text.lastIndexOf('\n') + 1);
            for (String line : whole.split("\n")) {
                if (line.isEmpty()) {
                    continue;
                }
                JsonNode parsed = JSON.readTree(line);
                if (event.equals(parsed.path("event").asText()) && (session == null
                        || session.equals(parsed.path("session").asText()))) {
                    lines.add(parsed);
                }
            }
        } catch (IOException unreadable) {
            throw new UncheckedIOException(unreadable);
        }
        return lines;
    }

    // --- broker ---

    private static String endpoints() {
        return System.getProperty("qwen.gate.rocketmq.endpoints");
    }

    private static String topic() {
        return System.getProperty("qwen.gate.rocketmq.topic");
    }

    /** Has the oracle read the Session's own lite topic as well. */
    private static void watch(String session) throws Exception {
        oracle.subscribeLite(session);
    }

    private int seenPublic(String session) throws Exception {
        int count = 0;
        for (String body : SEEN) {
            ManagedEventEnvelope envelope = ManagedEventEnvelopes.parse(JSON.readTree(body));
            if (session.equals(envelope.sessionId())
                    && ManagedEventEnvelopes.STREAM_PUBLIC_EVENT.equals(envelope.stream())) {
                count++;
            }
        }
        return count;
    }

    private Set<String> seenPublicEventIds(String session) throws Exception {
        Set<String> ids = new HashSet<>();
        for (String body : SEEN) {
            ManagedEventEnvelope envelope = ManagedEventEnvelopes.parse(JSON.readTree(body));
            if (session.equals(envelope.sessionId())
                    && ManagedEventEnvelopes.STREAM_PUBLIC_EVENT.equals(envelope.stream())) {
                ids.add(envelope.eventId());
            }
        }
        return ids;
    }

    private List<ManagedEventEnvelope> seenWakes(String session) throws Exception {
        Map<Long, ManagedEventEnvelope> wakes = new java.util.TreeMap<>();
        for (String body : SEEN) {
            ManagedEventEnvelope envelope = ManagedEventEnvelopes.parse(JSON.readTree(body));
            if (session.equals(envelope.sessionId()) && tenant.equals(envelope.tenantId())
                    && ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL.equals(
                            envelope.stream())
                    && "wake.requested".equals(envelope.kind())) {
                wakes.put(envelope.sequence(), envelope);
            }
        }
        return new ArrayList<>(wakes.values());
    }

    /** The Session's committed wakes, as the journal wire sent them. */
    private List<ManagedEventEnvelope> committedWakes(String session, int count) {
        await().atMost(DELIVERY).until(() -> seenWakes(session).size() >= count);
        try {
            return seenWakes(session);
        } catch (Exception unreadable) {
            throw new IllegalStateException(unreadable);
        }
    }

    /** The wake sequences of the Session the broker has carried, on any lane read. */
    private List<Long> sentWakes(String session) throws Exception {
        return seenWakes(session).stream().map(ManagedEventEnvelope::sequence).toList();
    }

    /**
     * The Session's committed wakes, read from its journal rather than the
     * broker: for a node with the flag off, or a wake never sent, the journal
     * is the only witness.
     */
    private List<ManagedEventEnvelope> journalEnvelopes(String session) throws Exception {
        List<ManagedEventEnvelope> wakes = new ArrayList<>();
        for (byte[] record : jdbc.queryForList("SELECT record_bytes FROM"
                + " ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY journal_revision", byte[].class, tenant, session)) {
            for (String line : new String(record, StandardCharsets.UTF_8).split("\n")) {
                JsonNode event = JSON.readTree(line).path("managedSession");
                if ("wake.requested".equals(event.path("kind").asText())) {
                    wakes.add(ManagedEventEnvelopes.from(event));
                }
            }
        }
        assertThat(wakes).as("committed wakes of %s", session).isNotEmpty();
        return wakes;
    }

    private List<Long> journalWakes(String session) throws Exception {
        return journalEnvelopes(session).stream().map(ManagedEventEnvelope::sequence).toList();
    }

    /**
     * SIGSTOPs the broker's gRPC proxy until closed — only the process the
     * pid file names that is listening on the gate's endpoint, and only once
     * it is seen stopped.
     */
    private static Frozen freezeProxy() throws Exception {
        String recorded = Files.readString(Path.of(System.getProperty(
                "qwen.gate.rocketmq.work-dir"), "proxy.pid")).trim();
        long pid = Long.parseLong(recorded.split(" ")[0]);
        String port = endpoints().substring(endpoints().lastIndexOf(':') + 1);
        assertThat(listeners(port)).as("the proxy on port %s", port)
                .contains(Long.toString(pid));
        frozenProxy = pid;
        signal(pid, "STOP");
        try {
            await().atMost(Duration.ofSeconds(10)).until(() -> run("ps", "-o", "stat=", "-p",
                    Long.toString(pid)).trim().startsWith("T"));
        } catch (RuntimeException | AssertionError unconfirmed) {
            signal(pid, "CONT");
            frozenProxy = 0;
            throw unconfirmed;
        }
        return () -> {
            signal(pid, "CONT");
            frozenProxy = 0;
        };
    }

    private static List<String> listeners(String port) throws Exception {
        String lsof = run("sh", "-c", "command -v lsof || true").trim();
        String out = lsof.isEmpty()
                ? run("sh", "-c", "ss -ltnpH 'sport = :" + port + "' | sed -n"
                        + " 's/.*pid=\\([0-9]*\\).*/\\1/p'")
                : run(lsof, "-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-t");
        return out.lines().map(String::trim).filter(line -> !line.isEmpty()).toList();
    }

    private static String run(String... command) throws Exception {
        Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
        String out = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
        return out;
    }

    private interface Frozen extends AutoCloseable {
        @Override
        public void close() throws Exception;
    }

    private static void signal(long pid, String signal) throws Exception {
        Process kill = new ProcessBuilder("kill", "-" + signal, Long.toString(pid))
                .redirectErrorStream(true).start();
        assertThat(kill.waitFor(10, TimeUnit.SECONDS)).isTrue();
        assertThat(kill.exitValue()).as("kill -%s %s", signal, pid).isZero();
    }

    private static void inject(ManagedEventEnvelope envelope) throws Exception {
        injector.send(provider.newMessageBuilder().setTopic(topic())
                .setLiteTopic(bootstrapLiteTopicFor(envelope.sessionId()))
                .setKeys(envelope.eventId())
                .setBody(ManagedEventEnvelopes.toJson(envelope)
                        .getBytes(StandardCharsets.UTF_8)).build());
    }

    private static String bootstrapLiteTopicFor(String session) {
        return WakeBootstrapLanes.liteTopicFor(
                BOOTSTRAP_LITE_TOPIC, WakeBootstrapLanes.DEFAULT_SHARDS, session);
    }

    // --- SQL ---

    private boolean leaseLive(String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject("SELECT writer_lease_until >"
                + " " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE tenant_id = ? AND"
                + " session_id = ? AND head_kind = 'MANAGED_SESSION'", Boolean.class,
                tenant, session));
    }

    private long stream(String session, String column) {
        return jdbc.queryForObject("SELECT " + column + " FROM ma_event_stream WHERE"
                + " tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                + " AND stream_id = ''", Long.class, tenant, session);
    }

    private Long wakeWatermark(String session) {
        return jdbc.queryForObject("SELECT wake_covered_sequence FROM ma_event_stream"
                + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                + " AND stream_id = ''", Long.class, tenant, session);
    }

    private long writerGeneration(String session) {
        return jdbc.queryForObject("SELECT writer_generation FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind ="
                + " 'MANAGED_SESSION'", Long.class, tenant, session);
    }

    private String writerId(String session) {
        return jdbc.queryForObject("SELECT writer_id FROM ma_session_head WHERE"
                + " tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                String.class, tenant, session);
    }

    // --- the model ---

    private static void reply(HttpExchange exchange) throws IOException {
        try (exchange) {
            exchange.getRequestBody().readAllBytes();
            ObjectNode chunk = JSON.createObjectNode();
            chunk.put("id", "mq3-fixture").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", MODEL);
            ObjectNode choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant")
                    .put("content", "MQ3_REPLY_" + MODEL_CALLS.incrementAndGet());
            choice.putNull("finish_reason");
            String first = "data: " + JSON.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
            byte[] body = (first + "data: " + JSON.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        }
    }

    // --- nodes ---

    private Node node(String name) {
        Node node = new Node(name, caseRoot.resolve(name));
        nodes.add(node);
        return node;
    }

    /** One control-plane node: a packaged Hosted Harness and the application. */
    private final class Node {
        public final String name;
        public final Path root;
        public Process harness;
        public Process spring;
        public int springPort;
        public String bootId;
        private Node sessionStoreNode = this;
        private Duration skew = Duration.ZERO;
        private final StringBuilder harnessOutput = new StringBuilder();

        public Node(String name, Path root) {
            this.name = name;
            this.root = root;
        }

        /**
         * Runs the application's JVM this far off the host clock, through
         * the libfaketime that {@code qwen.gate.faketime.library} names: the
         * process's wall clock moves, monotonic time does not, and the
         * node's Harness keeps the host clock.
         */
        public Node skewed(Duration skew) {
            this.skew = skew;
            return this;
        }

        public Node start(boolean transport) throws Exception {
            Files.createDirectories(root);
            startSpring(transport);
            startHarness(System.nanoTime() + Duration.ofSeconds(90).toNanos());
            awaitHarnessContract();
            return this;
        }

        public void startHarness() throws Exception {
            startHarness(System.nanoTime() + Duration.ofSeconds(90).toNanos());
        }

        public void startHarness(long deadline) throws Exception {
            Path home = Files.createDirectories(root.resolve("home"));
            Path config = Files.createDirectories(home.resolve(".qwen"));
            Path workspace = Files.createDirectories(root.resolve("workspace"));
            Path temporary = Files.createDirectories(root.resolve("tmp"));
            String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
            Files.writeString(config.resolve("settings.json"), JSON.writeValueAsString(Map.of(
                    "security", Map.of("auth", Map.of("selectedType", "openai")),
                    "model", Map.of("name", MODEL), "telemetry", Map.of("enabled", false),
                    "modelProviders", Map.of("openai", List.of(Map.of("id", MODEL,
                            "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
            Path healthFile = root.resolve("runtime").resolve("hosted-harness-health.json");
            Files.deleteIfExists(healthFile);
            ProcessBuilder builder = new ProcessBuilder(
                    System.getProperty("node.executable", "node"),
                    Path.of(System.getProperty("qwen.cli.entry")).toAbsolutePath().toString(),
                    "serve", "--profile", "hosted-harness", "--http-bridge",
                    "--require-auth", "--no-web",
                    "--workspace", workspace.toString()).directory(workspace.toFile())
                    .redirectErrorStream(true);
            Map<String, String> environment = builder.environment();
            environment.clear();
            environment.put("PATH", System.getenv("PATH"));
            environment.putAll(Map.of("HOME", home.toString(),
                    "QWEN_HOME", config.toString(),
                    "QWEN_RUNTIME_DIR", root.resolve("runtime").toString(),
                    "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                    "OPENAI_API_KEY", "fake-local-key", "OPENAI_BASE_URL", modelUrl,
                    "OPENAI_MODEL", MODEL, "QWEN_MODEL", MODEL,
                    "QWEN_SERVER_TOKEN", TOKEN,
                    "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
            environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", name);
            environment.put("QWEN_MANAGED_HARNESS_WORK_URL",
                    "http://127.0.0.1:" + springPort);
            environment.put("TMPDIR", temporary.toString());
            environment.put("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                    root.resolve("system-settings.json").toString());
            environment.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                    root.resolve("system-defaults.json").toString());
            environment.put("QWEN_CODE_TRUSTED_FOLDERS_PATH",
                    root.resolve("trusted-folders.json").toString());
            harness = builder.start();
            STARTED.add(harness);
            Path log = root.resolve("harness.log");
            Thread.ofPlatform().daemon().start(() -> {
                try (var reader = harness.inputReader(StandardCharsets.UTF_8)) {
                    char[] buffer = new char[2048];
                    for (int count; (count = reader.read(buffer)) >= 0;) {
                        String text = new String(buffer, 0, count);
                        synchronized (harnessOutput) {
                            harnessOutput.append(text);
                        }
                        Files.writeString(log, text, java.nio.file.StandardOpenOption.CREATE,
                                java.nio.file.StandardOpenOption.APPEND);
                    }
                } catch (IOException ended) {
                    // The process is gone; the log holds what it said.
                }
            });
            await().atMost(remainingBootTime(deadline, Duration.ofSeconds(60)))
                    .pollDelay(Duration.ZERO).pollInterval(Duration.ofMillis(100))
                    .until(() -> {
                        assertThat(harness.isAlive()).as("%s Harness exited:\n%s", name,
                                harnessOutput()).isTrue();
                        JsonNode health = HostedGateTestSupport.readHarnessHealth(healthFile);
                        if (health == null
                                || health.path("pid").asLong(-1L) != harness.pid()
                                || health.path("bootId").asText("").isBlank()) {
                            return false;
                        }
                        bootId = health.path("bootId").asText();
                        return true;
                    });
        }

        private String harnessOutput() {
            synchronized (harnessOutput) {
                return harnessOutput.toString();
            }
        }

        public void startSpring(boolean transport) throws Exception {
            // Only the first boot of the class migrates the schema.
            Duration boot = Duration.ofSeconds(schemaReady ? 90 : 180);
            long deadline = System.nanoTime() + boot.toNanos();
            boolean firstBoot = springPort == 0;
            Path ready = root.resolve("ready.json");
            Path log = root.resolve("spring.log");
            for (int attempt = 0; ; attempt++) {
                long offset = Files.exists(log) ? Files.size(log) : 0;
                launch(transport);
                await().atMost(remainingBootTime(deadline, boot))
                        .pollDelay(Duration.ZERO).pollInterval(Duration.ofMillis(100)).until(() ->
                                Files.exists(ready) || !spring.isAlive());
                if (spring.isAlive() || Files.exists(ready) || !firstBoot
                        || attempt >= 2 || spring.exitValue() == 0) {
                    break;
                }
                byte[] bytes = Files.readAllBytes(log);
                int from = (int) Math.min(offset, bytes.length);
                String failure = new String(bytes, from, bytes.length - from, StandardCharsets.UTF_8);
                if (!failure.contains("Port " + springPort + " was already in use.")
                        || System.nanoTime() >= deadline) {
                    break;
                }
                springPort = 0;
            }
            long observed = System.currentTimeMillis();
            assertThat(spring.isAlive()).as("%s failed to start:\n%s", name,
                    tail(root.resolve("spring.log"))).isTrue();
            schemaReady = true;
            if (harness != null && harness.isAlive()) {
                awaitHarnessContract();
            }
            if (!skew.isZero()) {
                // An LD_PRELOAD the loader cannot use is ignored with a
                // warning: prove the node's wall clock really moved.
                long nodeClock = lines(this, "ready").getLast().path("at").asLong();
                assertThat(Duration.ofMillis(nodeClock - observed).minus(skew).abs())
                        .as("%s wall clock off the host's by %s", name, skew)
                        .isLessThan(Duration.ofMinutes(1));
            }
        }

        private void launch(boolean transport) throws Exception {
            // Keep the listener address across a restart.
            if (springPort == 0) {
                springPort = freePort();
            }
            Map<String, String> properties = new LinkedHashMap<>();
            properties.put("server.address", "127.0.0.1");
            properties.put("server.port", Integer.toString(springPort));
            properties.put("spring.datasource.url", databaseUrl);
            properties.put("spring.datasource.username", System.getProperty("mysql.user"));
            properties.put("spring.datasource.password",
                    System.getProperty("mysql.password", ""));
            properties.put("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver");
            properties.put("qwen.managed-agent.session-store.enabled", "true");
            properties.put("qwen.managed-agent.session-store.base-url",
                    "http://127.0.0.1:" + sessionStoreNode.springPort);
            properties.put("qwen.managed-agent.session-store.binding-key",
                    HostedGateTestSupport.PULL_BINDING_KEY);
            properties.put("qwen.managed-agent.session-store.workspace-id", WORKSPACE);
            properties.put("qwen.managed-agent.session-store.writer-lease-duration",
                    WRITER_LEASE);
            properties.put("qwen.managed-agent.trusted-actor-header",
                    "X-Qwen-Actor-Id");
            properties.put("qwen.managed-agent.harness.enabled", "true");
            properties.put("qwen.managed-agent.harness.token", TOKEN);
            properties.put("qwen.managed-agent.harness.capability-digest", DIGEST);
            properties.put("qwen.managed-agent.runtime-broker.enabled", "false");
            properties.put("qwen.managed-agent.dispatch.scan-delay", "200ms");
            properties.put("qwen.managed-agent.dispatch.lease-duration", "6s");
            properties.put("qwen.managed-agent.dispatch.lease-renew-interval", "2s");
            properties.put("qwen.managed-agent.dispatch.retry-initial-delay", "500ms");
            properties.put("qwen.managed-agent.dispatch.retry-max-delay", "2s");
            properties.put("qwen.managed-agent.event-transport.enabled",
                    Boolean.toString(transport));
            properties.put("qwen.managed-agent.event-transport.endpoints", endpoints());
            properties.put("qwen.managed-agent.event-transport.topic", topic());
            properties.put("qwen.managed-agent.event-transport.wake-bootstrap-lite-topic",
                    BOOTSTRAP_LITE_TOPIC);
            properties.put("qwen.managed-agent.event-transport.wake-bootstrap-shards",
                    Integer.toString(WakeBootstrapLanes.DEFAULT_SHARDS));
            properties.put("qwen.managed-agent.event-transport.owner-reconcile-interval",
                    "500ms");
            Path ready = root.resolve("ready.json");
            Files.deleteIfExists(ready);
            Path config = root.resolve("node.json");
            JSON.writeValue(config.toFile(), Map.of("node", name, "root", root.toString(),
                    "shared", shared.toString(), "ready", ready.toString(),
                    "properties", properties));
            ProcessBuilder builder = new ProcessBuilder(
                    Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", System.getProperty("surefire.test.class.path",
                            System.getProperty("java.class.path")),
                    EventTransportNodeMain.class.getName(), config.toString())
                    .redirectErrorStream(true)
                    .redirectOutput(ProcessBuilder.Redirect.appendTo(
                            root.resolve("spring.log").toFile()));
            if (!skew.isZero()) {
                builder.environment().put("LD_PRELOAD",
                        System.getProperty("qwen.gate.faketime.library"));
                builder.environment().put("FAKETIME", (skew.isNegative() ? "-" : "+")
                        + skew.abs().toSeconds());
                builder.environment().put("FAKETIME_DONT_FAKE_MONOTONIC", "1");
            }
            spring = builder.start();
            STARTED.add(spring);
        }

        private void awaitHarnessContract() {
            await().atMost(Duration.ofSeconds(30)).pollDelay(Duration.ZERO)
                    .pollInterval(Duration.ofMillis(100)).until(() -> {
                        HttpURLConnection connection = null;
                        try {
                            connection = (HttpURLConnection) URI.create("http://127.0.0.1:"
                                    + springPort + "/actuator/health").toURL().openConnection();
                            connection.setConnectTimeout(1000);
                            connection.setReadTimeout(1000);
                            return connection.getResponseCode() == 200;
                        } catch (IOException unavailable) {
                            return false;
                        } finally {
                            if (connection != null) {
                                connection.disconnect();
                            }
                        }
                    });
        }

        public void crashSpring() {
            kill(spring);
        }

        /** Restarts the whole node: a new Harness, the same address. */
        public void restart(boolean transport) throws Exception {
            crash();
            synchronized (harnessOutput) {
                harnessOutput.setLength(0);
            }
            start(transport);
        }

        public void crash() {
            kill(spring);
            kill(harness);
        }

        private void kill(Process process) {
            if (process != null && process.isAlive()) {
                process.descendants().forEach(ProcessHandle::destroyForcibly);
                process.destroyForcibly();
                try {
                    process.waitFor(10, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }

    private static Duration remainingBootTime(long deadline, Duration limit) {
        return Duration.ofNanos(Math.max(1,
                Math.min(limit.toNanos(), deadline - System.nanoTime())));
    }

    private static int freePort() throws IOException {
        try (ServerSocket socket = new ServerSocket(0, 0, InetAddress.getLoopbackAddress())) {
            return socket.getLocalPort();
        }
    }

    private static String readLogFrom(Path log, long offset) throws IOException {
        if (!Files.exists(log)) {
            return "";
        }
        byte[] bytes = Files.readAllBytes(log);
        int from = (int) Math.min(offset, bytes.length);
        return new String(bytes, from, bytes.length - from, StandardCharsets.UTF_8);
    }

    private static String tail(Path log) {
        try {
            List<String> lines = Files.readAllLines(log);
            return String.join("\n", lines.subList(Math.max(0, lines.size() - 80),
                    lines.size()));
        } catch (IOException unreadable) {
            return "(no log)";
        }
    }

    private static void deleteRecursively(Path root) throws IOException {
        if (!Files.exists(root)) {
            return;
        }
        try (var paths = Files.walk(root)) {
            for (Path path : paths.sorted(java.util.Comparator.reverseOrder()).toList()) {
                Files.delete(path);
            }
        }
    }
}
