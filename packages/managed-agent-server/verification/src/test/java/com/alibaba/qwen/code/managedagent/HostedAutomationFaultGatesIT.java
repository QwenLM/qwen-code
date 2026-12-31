package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.awaitility.core.ConditionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.stream.LongStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * FG11 (#14446): the automation domains, {@code schedule} and
 * {@code automation_run}, on the packaged stack: in-JVM Spring with the
 * scanner on, a real Harness behind a relay, a real MySQL schema and a
 * model stub.
 */
class HostedAutomationFaultGatesIT {
    private static final String TOKEN = "fg11-local-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    // A public task event cursor: base64url of its scope key and sequence.
    private static final Pattern TASK_CURSOR = Pattern.compile("tev2:[^:]+:([0-9]+)");
    private static final String OPERATIONS = "/automations/operations";
    // The Harness store client's bounded retry of one commit (http-managed-session-store.ts).
    private static final int STORE_ATTEMPTS = 3;

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    // The letter under test names the tenant, the case selector and the evidence directory.
    private String letter;
    private String tenant;
    private final List<String> modelPrompts = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final CountDownLatch heldModel = new CountDownLatch(1);
    // Every automation operation Spring sent the Harness, in order.
    private final List<Operation> operations = new CopyOnWriteArrayList<>();
    private final Map<String, Predicate<JsonNode>> armed = new ConcurrentHashMap<>();
    // Operations a rule parks before they reach the Harness, until the case lets them go.
    private final Map<String, Hold> holds = new ConcurrentHashMap<>();
    private final Map<String, HostedLifecycleRelay.Request> polledRequests = new ConcurrentHashMap<>();
    private final AtomicInteger activeHolds = new AtomicInteger();
    private final Queue<JsonNode> releasedWorkItems = new ConcurrentLinkedQueue<>();
    // The store refusals this test installed, by case, dropped again in teardown.
    private final Map<String, String> refusals = new ConcurrentHashMap<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HostedLifecycleRelay harnessRelay;
    // Fronts Spring for the public-reply case: the Idempotency-Key whose 202 it drops once.
    private HostedLifecycleRelay publicRelay;
    private final AtomicReference<String> publicDrop = new AtomicReference<>();
    // Parks the scanner while the clock-bound cases set up.
    private CountDownLatch scannerHold;
    // Parks the message materializer while FG11e stages lagging or gapped projections.
    private CountDownLatch materializerHold;
    // Parks SQL WakeRecovery until FG11e has committed the dropped wake claim watermark.
    private CountDownLatch wakeHold;
    private Process harness;
    // Kept for a cold restart.
    private Path harnessCli;
    private int brokerPort;
    // Spring arguments a test adds before it boots.
    private final List<String> springExtras = new ArrayList<>();
    // FG11f: the publication case faults the physical object write and keeps
    // whatever the store accepted, so the assertions read the same bytes.
    private HostedGateTestSupport.PublicationFaults publicationFaults;
    // Cases that close a Session need the Workspace lifecycle the guard gates.
    private boolean workspaceLifecycle;
    // FG11g: the gate cases run their probe as a Shell execution of a public
    // Shell Session, so the deployment admits Shell definitions and a durable
    // local-process Runtime, as the publication arms do.
    private boolean shellSessions;
    private final Map<String, byte[]> publicationObjects = new ConcurrentHashMap<>();
    private final Map<String, Integer> physicalPuts = new ConcurrentHashMap<>();
    private final AtomicInteger publicationFaultsSeen = new AtomicInteger();
    private final AtomicInteger shellSteps = new AtomicInteger();
    // Fronts the Session Store for the Harness when a test asks for it before booting, and
    // drops the answer to the one commit whose command id is armed.
    private boolean storeRelayed;
    private HostedLifecycleRelay storeRelay;
    private final AtomicReference<String> storeDrop = new AtomicReference<>();
    private final AtomicReference<String> storeDropBeforeCommit = new AtomicReference<>();
    private final List<String> storeCommits = new CopyOnWriteArrayList<>();
    // Commits a crash case parks before the store sees them, then drops: the killed Harness
    // never committed that revision.
    private final Map<String, Hold> storeHolds = new ConcurrentHashMap<>();
    // Commits a crash case parks after MySQL commits them, before the answer reaches the Harness.
    private final Map<String, Hold> storeAfterHolds = new ConcurrentHashMap<>();
    private Path decoy;
    private String node;
    private int port;
    // FG11e: the Session stream clients a case opened, cut in teardown.
    private final List<SessionStream> streams = new CopyOnWriteArrayList<>();

    record Operation(String kind, String scheduleId, String occurrenceKey, String body, int status,
            boolean dropped) { }

    record Hold(Predicate<JsonNode> rule, CountDownLatch reached, CountDownLatch release) { }

    @Test
    @Timeout(600)
    void fg11aLostRepliesNeverFireTwiceOnMySql() throws Exception {
        boot("fg11a");
        // The clock-bound cases arm first and settle on the next minute boundary, while the
        // others run against their own Sessions in the meantime. The scanner's only thread is
        // parked until all three are armed, so no slot fires before its fault is in place or its
        // held run is live; a boundary that passes meanwhile is still timely when it lets go.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        Clocked scheduled = selected("fg11a", "scheduled-fire-reply") ? scheduledFireReply() : null;
        Clocked reconcile = selected("fg11a", "reconcile-reply") ? reconcileReply() : null;
        Clocked retire = selected("fg11a", "retire-reply") ? retireReply() : null;
        scannerHold.countDown();
        if (selected("fg11a", "create-reply")) {
            createReply();
        }
        if (selected("fg11a", "update-reply")) {
            updateReply();
        }
        if (selected("fg11a", "noop-update-reply")) {
            noopUpdateReply();
        }
        if (selected("fg11a", "manual-run-reply")) {
            manualRunReply();
        }
        if (selected("fg11a", "public-reply")) {
            publicReply();
        }
        for (Clocked clocked : new Clocked[] {scheduled, reconcile, retire}) {
            if (clocked != null) {
                clocked.settle();
            }
        }
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', reason) FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND outcome = 'unknown'", String.class, tenant)).as("unknown occurrences")
                .isEmpty();
        assertThat(armed).as("every armed reply was dropped").isEmpty();
        assertNoModelFailure();
    }

    interface Clocked {
        void settle() throws Exception;
    }

    // create-reply: the Harness committed the definition and its 202 is lost. The public
    // answer is 503 automation_operation_unknown; the retry under the same key re-drives the
    // same operation id and answers the committed revision 1 without committing again.
    private void createReply() throws Exception {
        String session = createSession("create");
        arm("create-reply", body -> kind(body, "define_schedule") && prompt(body).contains("FG11A_CREATE"));
        Map<String, Object> definition = definition(session, "FG11A_CREATE", "0 0 1 1 *");
        assertRefused(send("POST", "/v1/agent-automations", definition, "create-reply"));
        JsonNode created = request("POST", "/v1/agent-automations", definition, "create-reply", 202);
        String id = created.path("id").asText();
        assertThat(created.path("definition_revision").asLong()).isEqualTo(1);
        // The verb's create of the never-attached Session also bound the
        // Harness boot id at Session level, so the next cold verb loads
        // instead of collecting the create's 409 (#14548).
        assertThat(jdbc.queryForObject(
                "SELECT harness_boot_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNotNull();
        assertOperations(id, "define_schedule", 2, 1);
        assertThat(sameOperationId(id, "define_schedule")).isTrue();
        assertThat(commands(session, "defineSchedule")).hasSize(1);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
    }

    // update-reply: a lost update answer, then a newer update under another key lands. The
    // retry answers the lost update's own committed revision and never commits over the newer.
    private void updateReply() throws Exception {
        String session = createSession("update");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_UPDATE", "0 0 1 1 *"),
                "update-base", 202).path("id").asText();
        arm("update-reply", body -> kind(body, "define_schedule") && prompt(body).contains("FG11A_UPDATE_ONE"));
        Map<String, Object> one = Map.of("prompt", "FG11A_UPDATE_ONE reply with FG11_DONE.");
        assertRefused(send("POST", "/v1/agent-automations/" + id, one, "update-one"));
        assertThat(request("POST", "/v1/agent-automations/" + id, Map.of("prompt",
                "FG11A_UPDATE_TWO reply with FG11_DONE."), "update-two", 202).path("definition_revision").asLong())
                .isEqualTo(3);
        assertThat(request("POST", "/v1/agent-automations/" + id, one, "update-one", 202)
                .path("definition_revision").asLong()).isEqualTo(2);
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("definition_revision")
                .asLong()).isEqualTo(3);
        assertThat(commands(session, "defineSchedule")).hasSize(3);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(3);
    }

    // noop-update-reply: an update that changes nothing commits only its replay marker; with
    // that answer lost, the retry answers revision 1 and the definition never moves.
    private void noopUpdateReply() throws Exception {
        String session = createSession("noop");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_NOOP", "0 0 1 1 *"),
                "noop-base", 202).path("id").asText();
        arm("noop-update-reply", body -> kind(body, "define_schedule") && id.equals(body.path("scheduleId")
                .asText()));
        Map<String, Object> same = Map.of("prompt", "FG11A_NOOP reply with FG11_DONE.");
        assertRefused(send("POST", "/v1/agent-automations/" + id, same, "noop-update"));
        assertThat(request("POST", "/v1/agent-automations/" + id, same, "noop-update", 202)
                .path("definition_revision").asLong()).isEqualTo(1);
        assertOperations(id, "define_schedule", 3, 1);
        assertThat(commands(session, "defineSchedule")).hasSize(2);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
    }

    // manual-run-reply: the fire committed both run revisions and woke the Turn, and its 202
    // is lost. The public answer is 503; the retry under the same key meets the same run, and
    // the occurrence has one run chain and one model Turn.
    private void manualRunReply() throws Exception {
        String session = createSession("manual");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_MANUAL", "0 0 1 1 *"),
                "manual-base", 202).path("id").asText();
        arm("manual-run-reply", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        assertRefused(send("POST", "/v1/agent-automations/" + id + "/runs", null, "manual-run"));
        JsonNode run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "manual-run", 202);
        assertThat(run.path("occurrence_key").asText()).isEqualTo("manual:manual-run");
        assertOneRun(session, id, run.path("id").asText(), "manual:manual-run", 2, 1);
    }

    // public-reply: Spring settled the create's receipt and its own 202 is lost on the way to
    // the caller. The retry replays the receipt; the Harness sees the operation once.
    private void publicReply() throws Exception {
        String session = createSession("public");
        Map<String, Object> definition = definition(session, "FG11A_PUBLIC", "0 0 1 1 *");
        publicDrop.set("public-reply");
        try {
            HttpResponse<String> answered = http.send(builder(publicRelay.uri() + "/v1/agent-automations",
                    "POST", definition, "public-reply").build(), HttpResponse.BodyHandlers.ofString());
            throw new AssertionError("The public 202 reached the caller: " + answered.statusCode() + " "
                    + answered.body());
        } catch (IOException dropped) {
            // The relay closed the connection after Spring answered.
        }
        assertThat(publicDrop.get()).as("the public 202 was dropped").isNull();
        HttpResponse<String> replay = send("POST", "/v1/agent-automations", definition, "public-reply");
        assertThat(replay.statusCode()).as(replay.body()).isEqualTo(202);
        assertThat(replay.headers().firstValue("X-Qwen-Idempotent-Replay")).contains("true");
        String id = json.readTree(replay.body()).path("id").asText();
        assertOperations(id, "define_schedule", 1, 0);
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    // scheduled-fire-reply: the scanner's fire of the next minute's slot commits and its 202
    // is lost. The scanner re-drives the occurrence once and the Harness answers the same run.
    private Clocked scheduledFireReply() throws Exception {
        String session = createSession("scheduled");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_SCHEDULED", "* * * * *"),
                "scheduled-base", 202).path("id").asText();
        arm("scheduled-fire-reply", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            String key = (String) occurrence.get("occurrence_key");
            assertThat(key).startsWith("schedule:");
            assertThat(((Number) occurrence.get("attempts")).intValue()).as("re-drives").isEqualTo(1);
            assertOneRun(session, id, (String) occurrence.get("run_id"), key, 2, 1);
            request("DELETE", "/v1/agent-automations/" + id, null, "scheduled-retire", 202);
        };
    }

    // reconcile-reply: a held manual run keeps the skip policy's count closed when the next
    // slot comes due, so the scanner asks reconcile_run, and that answer is lost. The slot is
    // skipped under its own refusal, never unknown, and the held run is left running.
    private Clocked reconcileReply() throws Exception {
        String session = createSession("reconcile");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_HOLD", "* * * * *"),
                "reconcile-base", 202).path("id").asText();
        String held = request("POST", "/v1/agent-automations/" + id + "/runs", null, "reconcile-hold", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:reconcile-hold")));
        arm("reconcile-reply", body -> kind(body, "reconcile_run") && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "skipped");
            assertThat((String) occurrence.get("occurrence_key")).startsWith("schedule:");
            assertThat((String) occurrence.get("reason")).isIn("overlap", "count_limit");
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && "reconcile_run".equals(operation.kind())).first().extracting(Operation::dropped)
                    .isEqualTo(true);
            assertThat(runState(held)).isEqualTo("running");
            request("DELETE", "/v1/agent-automations/" + id, null, "reconcile-retire", 202);
            heldModel.countDown();
            waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(held)));
        };
    }

    // retire-reply: the retire committed and its 202 is lost. The journal commit projected the
    // retired mirror in the same transaction, so the retry answers that committed retire as its
    // replay without asking the Harness again, and the every-minute definition never fires
    // after it.
    private Clocked retireReply() throws Exception {
        String session = createSession("retire");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_RETIRE", "* * * * *"),
                "retire-base", 202).path("id").asText();
        arm("retire-reply", body -> kind(body, "retire_schedule") && id.equals(body.path("scheduleId").asText()));
        assertRefused(send("DELETE", "/v1/agent-automations/" + id, null, "retire-reply"));
        HttpResponse<String> retry = send("DELETE", "/v1/agent-automations/" + id, null, "retire-reply");
        assertThat(retry.statusCode()).as(retry.body()).isEqualTo(202);
        assertThat(retry.headers().firstValue("X-Qwen-Idempotent-Replay")).contains("true");
        assertThat(json.readTree(retry.body()).path("state").asText()).isEqualTo("retired");
        long retiredAt = System.currentTimeMillis();
        assertOperations(id, "retire_schedule", 1, 1);
        assertThat(commands(session, "retireSchedule")).hasSize(1);
        return () -> {
            // The boundary has passed once the other clock-bound cases settled; a slot before
            // the retire may have fired, none after it.
            waiting().atMost(Duration.ofSeconds(70)).until(() -> System.currentTimeMillis()
                    >= (retiredAt / 60_000 + 1) * 60_000 + 5_000);
            assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                    + " AND schedule_id = ? AND slot > ?", String.class, tenant, id, retiredAt)).isEmpty();
        };
    }

    @Test
    @Timeout(600)
    void fg11bStoreFaultsNeverFireTwiceOnMySql() throws Exception {
        assumeTrue(anySelected("fg11b", "occurrence-insert", "occurrence-settle", "watermark", "revision-race",
                "revision-race-timeout", "receipt-claim", "receipt-settle"));
        boot("fg11b");
        // As in FG11a, the clock-bound cases set up with the scanner parked, so each fault is in
        // place before the minute boundary its slot fires on.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        Clocked insert = selected("fg11b", "occurrence-insert") ? occurrenceInsert() : null;
        Clocked settle = selected("fg11b", "occurrence-settle") ? occurrenceSettle() : null;
        Clocked watermark = selected("fg11b", "watermark") ? watermark() : null;
        Clocked race = selected("fg11b", "revision-race") ? revisionRace() : null;
        Clocked raceTimeout = selected("fg11b", "revision-race-timeout") ? revisionRaceTimeout() : null;
        scannerHold.countDown();
        if (selected("fg11b", "receipt-claim")) {
            receiptClaim();
        }
        if (selected("fg11b", "receipt-settle")) {
            receiptSettle();
        }
        for (Clocked clocked : new Clocked[] {insert, settle, watermark, race, raceTimeout}) {
            if (clocked != null) {
                clocked.settle();
            }
        }
        // A store fault never settles a slot: only a definitive refusal or a stale, retired or
        // missing definition does, and none of these cases has one.
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', outcome, ' ', COALESCE(reason, ''))"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND outcome IN ('skipped', 'unknown')",
                String.class, tenant)).as("skipped or unknown occurrences").isEmpty();
        assertThat(holds).as("every hold was reached").isEmpty();
        assertNoModelFailure();
    }

    @Test
    @Timeout(600)
    void fg11bHarnessStoreFaultsNeverRunTwiceOnMySql() throws Exception {
        // The two FG11b methods share one case selector; neither boots for the other's case.
        assumeTrue(anySelected("fg11b", "store-transport", "store-transport-before-commit",
                "revision-1", "revision-2", "projection"));
        // A restarted Harness takes a Session over once its dead writer's lease lapses.
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        storeRelayed = true;
        boot("fg11b");
        if (selected("fg11b", "store-transport")) {
            storeTransport();
        }
        if (selected("fg11b", "store-transport-before-commit")) {
            storeTransportBeforeCommit();
        }
        if (selected("fg11b", "revision-1")) {
            revisionRefused("revision-1", "rev1", 1);
        }
        if (selected("fg11b", "revision-2")) {
            revisionRefused("revision-2", "rev2", 2);
        }
        if (selected("fg11b", "projection")) {
            projectionRefused();
        }
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', outcome, ' ', COALESCE(reason, ''))"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND outcome IN ('skipped', 'unknown')",
                String.class, tenant)).as("skipped or unknown occurrences").isEmpty();
        assertNoModelFailure();
    }

    @Test
    @Timeout(600)
    void fg11cHarnessCrashesNeverRunTwiceOnMySql() throws Exception {
        assumeTrue(anySelected("fg11c", "claim-crash", "turn-crash", "settled-crash"));
        // A restarted Harness takes a Session over once its dead writer's lease lapses.
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        storeRelayed = true;
        boot("fg11c");
        if (selected("fg11c", "claim-crash")) {
            claimCrash();
        }
        if (selected("fg11c", "turn-crash")) {
            turnCrash();
        }
        if (selected("fg11c", "settled-crash")) {
            settledCrash();
        }
        assertThat(storeHolds).as("every store hold was reached").isEmpty();
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', reason) FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND outcome = 'unknown'", String.class, tenant))
                .as("unknown occurrences").isEmpty();
        assertNoModelFailure();
    }

    // parked-tool-crash (issue #15750): the Harness is SIGKILLed while a
    // wake turn's Runtime Shell tool call is actively parked inside the
    // durable local-process Runtime Broker. A later slot's reconcile reloads
    // the Session; settleCrashedWakeTurnAftermath settles the run once as
    // failed/outcome_unknown, terminates the parked Runtime execution, and
    // consumes the input without ever replaying the tool call or model turn.
    @Test
    @Timeout(600)
    void fg11cParkedToolHarnessKillNeverReplaysOnMySql() throws Exception {
        assumeTrue(selected("fg11c", "parked-tool-crash"));
        assertThat(System.getProperty("os.name"))
                .as("FG11c parked-tool-crash runs POSIX shell choreography")
                .doesNotContainIgnoringCase("windows");
        shellSessions = true;
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        boot("fg11c");
        String agentDef = request("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Run the Shell command the prompt names.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")), "fg11c-tool-definition", 202)
                .path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", agentDef, "idempotencyKey", "fg11c-tool-session", "input", List.of(),
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "fg11c-tool-session", 202).path("sessionId").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "FG11_WARM parked-tool"))),
                "fg11c-tool-warm", 202);
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .containsExactly("COMPLETED"));
        // Park the scanner until the manual run reaches the parked-tool crash point.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = create(session, "FG11C_PARKED_TOOL", "* * * * *", "parked-tool-base");
        java.util.Set<String> answeredActions = ConcurrentHashMap.newKeySet();
        Thread approver = Thread.ofVirtual().start(() -> {
            for (int attempt = 0; attempt < 240 && !Thread.currentThread().isInterrupted(); attempt++) {
                try {
                    JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                            Map.of("sessionId", session), "fg11c-tool-actions-" + attempt, 200);
                    for (JsonNode action : page.path("data")) {
                        String actionId = action.path("actionId").asText();
                        if (!answeredActions.add(actionId)) {
                            continue;
                        }
                        request("POST", "/api/agent/web-shell/v1/actions/respond", Map.of(
                                "sessionId", session,
                                "actionId", actionId,
                                "idempotencyKey", "fg11c-tool-respond-" + actionId,
                                "requestId", "fg11c-parked-tool",
                                "response", Map.of("kind", "permission", "optionId", "allow",
                                        "inputRevision", action.path("inputRevision").asLong(),
                                        "policyRevision", action.path("policyRevision").asText())),
                                "fg11c-tool-respond-" + actionId, 202);
                    }
                    Thread.sleep(500);
                } catch (InterruptedException stopped) {
                    return;
                } catch (Exception transientFailure) {
                    // The action may not exist yet; keep polling.
                }
            }
        });
        Path childDir = temporary.resolve("workspace-0").resolve("child");
        Path startedMarker = childDir.resolve("tool-started");
        Path runsLog = childDir.resolve("tool-runs.log");
        Path releaseMarker = childDir.resolve("tool-release");
        long toolPid = -1L;
        try {
            String key = "parked-tool-run";
            String runId = request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202)
                    .path("id").asText();
            waiting().atMost(Duration.ofSeconds(90)).until(() -> Files.exists(startedMarker));
            List<String> startedPids = Files.readAllLines(runsLog);
            assertThat(startedPids).as("Runtime shell tool started once").hasSize(1);
            toolPid = Long.parseLong(startedPids.getFirst().trim());
            long observedPid = toolPid;
            assertThat(ProcessHandle.of(observedPid).map(ProcessHandle::isAlive).orElse(false))
                    .as("Runtime shell process %d is parked before Harness SIGKILL", observedPid)
                    .isTrue();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                    + " WHERE harness_session_id = ?", Integer.class, session))
                    .as("one Runtime tool execution admitted before SIGKILL").isEqualTo(1);
            assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                    .containsExactly(runId + ":1", runId + ":2");

            long generation = coldRestart(session);
            // Let the next minute slot drive reconcile_run on the restarted Harness.
            scannerHold.countDown();
            waiting().atMost(Duration.ofSeconds(210)).untilAsserted(() -> {
                assertNoModelFailure();
                assertThat(runState(runId)).isEqualTo("failed");
            });
            assertThat(writerGeneration(session)).as("the reloaded Session's writer")
                    .isGreaterThan(generation);
            assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                    .containsExactly(runId + ":3");
            assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                    .containsExactly(runId + ":input:accepted");
            assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                    && prompt.contains("Occurrence: manual:" + key))
                    .as("model Turns of the crashed run").hasSize(1);
            // The parked Runtime execution must be stopped and never replayed.
            waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
                assertThat(ProcessHandle.of(observedPid).map(ProcessHandle::isAlive).orElse(false))
                        .as("parked Runtime shell process %d was stopped by aftermath", observedPid)
                        .isFalse();
                List<Map<String, Object>> executions = jdbc.queryForList(
                        "SELECT execution_state, is_cancel_requested FROM ma_tool_execution"
                                + " WHERE harness_session_id = ?", session);
                assertThat(executions).as("one Runtime tool execution, never replayed").hasSize(1);
                assertThat(executions.getFirst().get("execution_state"))
                        .as("parked Runtime execution reached a terminal state")
                        .isIn("SETTLED", "ABANDONED");
                assertThat(executions.getFirst().get("is_cancel_requested"))
                        .as("aftermath requested cancellation of the parked Runtime execution")
                        .isIn(Boolean.TRUE, 1, 1L);
            });
            assertThat(Files.readAllLines(runsLog))
                    .as("Runtime shell command executed once and was never replayed").hasSize(1);
            request("DELETE", "/v1/agent-automations/" + id, null, "parked-tool-retire", 202);
            assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', reason) FROM ma_schedule_occurrence"
                    + " WHERE tenant_id = ? AND outcome = 'unknown'", String.class, tenant))
                    .as("unknown occurrences").isEmpty();
            assertNoModelFailure();
        } finally {
            approver.interrupt();
            try {
                Files.writeString(releaseMarker, "release\n");
            } catch (IOException ignored) {
                // Best-effort release if the shell process was still waiting.
            }
            if (toolPid > 0) {
                ProcessHandle.of(toolPid).ifPresent(process -> {
                    process.descendants().forEach(ProcessHandle::destroyForcibly);
                    process.destroyForcibly();
                });
            }
        }
    }

    // claim-crash: the Harness dies between the run's claim (revision 1) and its dispatch
    // (revision 2), which it was holding before the store. The scanner re-drives the same
    // claim, the replay completes the dispatch on the reloaded Session, and the run executes
    // once: one chain, one accepted input and one model Turn.
    private void claimCrash() throws Exception {
        String session = createSession("claim-crash");
        String id = create(session, "FG11C_CLAIM", "0 0 1 1 *", "claim-crash-base");
        String key = "claim-crash-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        Hold hold = storeHold("claim-crash", body -> (runId + ":2").equals(body.path("commandId").asText()));
        var answer = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                return send("POST", "/v1/agent-automations/" + id + "/runs", null, key);
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }, modelExecutor);
        assertThat(hold.reached().await(90, TimeUnit.SECONDS)).as("revision 2 reached the store").isTrue();
        assertThat(commands(session, "fireRun")).containsExactly(runId + ":1");
        long generation = coldRestart(session);
        hold.release().countDown();
        assertUnknown(answer.get(90, TimeUnit.SECONDS));
        waiting().atMost(Duration.ofSeconds(120)).until(() -> "completed".equals(runState(runId)));
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        // The first fire never answered; each later re-drive meets the same run.
        assertOneRun(session, id, runId, "manual:" + key, -1, 0);
    }

    // turn-crash: the Harness dies with the wake turn's model call in flight. The later slot's
    // reconcile loads the Session, whose aftermath settles the run exactly once as
    // failed/outcome_unknown: the input stays consumed and the turn is never re-run.
    private void turnCrash() throws Exception {
        String session = createSession("turn-crash");
        // Park the scanner until the manual run reaches the crash point: a minute boundary
        // during setup would otherwise admit a scheduled occurrence of its own.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = create(session, "FG11C_HOLD", "* * * * *", "turn-crash-base");
        String key = "turn-crash-run";
        String runId = request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(90)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("Automation ID: " + id)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        long generation = coldRestart(session);
        // Let the next minute slot drive the reconcile now that the crash is in place.
        scannerHold.countDown();
        waiting().atMost(Duration.ofSeconds(210)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(runState(runId)).isEqualTo("failed");
        });
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                && prompt.contains("Occurrence: manual:" + key)).as("model Turns of the crashed run").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "turn-crash-retire", 202);
    }

    // settled-crash: the turn settled, and the Harness died before revision 3 reached the
    // store. On reload the run settles from the journal's turn.settled as completed, exactly
    // once, and the input is not run again.
    private void settledCrash() throws Exception {
        String session = createSession("settled-crash");
        // Park the scanner until the manual run reaches the crash point: a minute boundary
        // during setup would otherwise admit a scheduled occurrence of its own.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        long epoch = placementEpoch(session);
        String id = createSettledCrashSchedule(session);
        // The killed Harness's last poll may still be held; it must not take the new Session's claim.
        assertThat(placementEpoch(session)).as("claims of the new Session").isEqualTo(epoch + 1);
        String key = "settled-crash-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        // Arm the hold before the POST: the Harness kicks the wake pump before answering
        // fire_run, so revision 3 can otherwise reach the store before the hold exists.
        Hold hold = storeHold("settled-crash", body -> (runId + ":3").equals(body.path("commandId").asText()));
        assertThat(request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202)
                .path("id").asText()).isEqualTo(runId);
        assertThat(hold.reached().await(90, TimeUnit.SECONDS)).as("revision 3 reached the store").isTrue();
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        long generation = coldRestart(session);
        hold.release().countDown();
        // Let the next minute slot drive the reconcile now that the crash is in place.
        scannerHold.countDown();
        waiting().atMost(Duration.ofSeconds(210)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(runState(runId)).isEqualTo("completed");
        });
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                && prompt.contains("Occurrence: manual:" + key)).as("model Turns of the settled run").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "settled-crash-retire", 202);
    }

    // The previous case restarted the Harness. A lost create response can mean
    // the definition already committed, so replay only that operation.
    private String createSettledCrashSchedule(String session) throws Exception {
        Map<String, Object> body = definition(session, "FG11C_SETTLED", "* * * * *");
        HttpResponse<String> created = waiting().atMost(Duration.ofSeconds(90))
                .pollDelay(Duration.ZERO).pollInterval(Duration.ofSeconds(1)).until(() -> {
                    HttpResponse<String> response = send("POST", "/v1/agent-automations", body, "settled-crash-base");
                    if (response.statusCode() == 503) {
                        assertThat(json.readTree(response.body()).path("error").path("code").asText())
                                .as(response.body()).isEqualTo("automation_operation_unknown");
                    } else {
                        assertThat(response.statusCode()).as(response.body()).isEqualTo(202);
                    }
                    return response;
                }, response -> response.statusCode() == 202);
        assertThat(commands(session, "defineSchedule")).hasSize(1);
        return json.readTree(created.body()).path("id").asText();
    }

    private Hold storeHold(String name, Predicate<JsonNode> rule) {
        Hold hold = new Hold(rule, new CountDownLatch(1), new CountDownLatch(1));
        assertThat(storeHolds.putIfAbsent(name, hold)).as(name).isNull();
        return hold;
    }

    private Hold storeAfterHold(String name, Predicate<JsonNode> rule) {
        Hold hold = new Hold(rule, new CountDownLatch(1), new CountDownLatch(1));
        assertThat(storeAfterHolds.putIfAbsent(name, hold)).as(name).isNull();
        return hold;
    }

    // revision-1 / revision-2: the journal refuses one revision of a manual run's fire. The
    // Harness's store client gives up after its bounded retry and the manual run answers a
    // retryable 503; the Session keeps the append unsettled instead of latching (#14570). Once
    // the refusal drops, the same key settles against the durable head — the revision never
    // landed — and retries, so the run fires once without a restart. Revision 1 refused leaves
    // nothing committed; revision 2 refused leaves the claim, which the replay completes.
    private void revisionRefused(String name, String marker, int revision) throws Exception {
        String session = createSession(marker);
        String id = create(session, "FG11B_" + marker.toUpperCase(), "0 0 1 1 *", marker + "-base");
        refuse(name, "INSERT", "ma_session_journal_tx", "NEW.session_id = '" + session
                + "' AND NEW.operation = 'fireRun' AND NEW.command_id LIKE '%:" + revision + "'", "NEW.command_id");
        String key = marker + "-run";
        String path = "/v1/agent-automations/" + id + "/runs";
        assertUnknown(send("POST", path, null, key));
        List<String> refused = refusedDetails(name);
        assertThat(refused).as("the store client's bounded retry").hasSizeGreaterThanOrEqualTo(STORE_ATTEMPTS);
        assertThat(refused).containsOnly(refused.getFirst());
        String runId = refused.getFirst().substring(0, refused.getFirst().lastIndexOf(':'));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("committed while refused").hasSize(revision - 1);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).isEmpty();
        dropRefusal(name);
        JsonNode run = retryUntilAccepted("POST", path, null, key);
        assertThat(run.path("id").asText()).isEqualTo(runId);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).hasSize(1);
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                + " schedule_id = ? AND occurrence_key = ?", String.class, tenant, id, "manual:" + key))
                .isEqualTo("fired");
    }

    // store-transport: the store commits a manual run's first revision and its answer to the
    // Harness is lost on the connection. The store client's bounded retry sends the same command
    // again, the store answers it as the commit it holds, and the fire goes on: the run fires
    // once, with no failure reaching the caller and no restart.
    private void storeTransport() throws Exception {
        String session = createSession("transport");
        String id = create(session, "FG11B_TRANSPORT", "0 0 1 1 *", "transport-base");
        String key = "transport-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        storeDrop.set(runId + ":1");
        JsonNode run = request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202);
        assertThat(run.path("id").asText()).isEqualTo(runId);
        assertThat(storeDrop.get()).as("the commit's answer was dropped").isNull();
        assertThat(storeCommits).filteredOn(commit -> commit.startsWith(runId + ":1 "))
                .as("the commit and its replay").hasSize(2).first().isEqualTo(runId + ":1 dropped");
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).hasSize(1);
    }

    // store-transport-before-commit: every attempt of a manual run's first revision drops on
    // the store connection before the store ever sees the commit. After the store client's
    // bounded retry exhausts, the public route answers retryable 503 with nothing committed,
    // keeping the append unsettled instead of latching (#14570). Once the transport recovers,
    // retrying the same key settles against the durable head (absent) and fires the run once
    // without a restart.
    private void storeTransportBeforeCommit() throws Exception {
        String session = createSession("transport-before");
        String id = create(session, "FG11B_TRANSPORT_BEFORE", "0 0 1 1 *", "transport-before-base");
        String key = "transport-before-run";
        String path = "/v1/agent-automations/" + id + "/runs";
        String runId = AutomationLedgerStore.automationRunId(id, "manual:" + key);
        storeDropBeforeCommit.set(runId + ":1");
        try {
            assertUnknown(send("POST", path, null, key));
            assertThat(storeCommits).filteredOn(commit -> commit.equals(runId + ":1 dropped-before-commit"))
                    .as("the store client's bounded retry before commit")
                    .hasSizeGreaterThanOrEqualTo(STORE_ATTEMPTS);
            assertThat(storeCommits).filteredOn(commit -> commit.startsWith(runId + ":1 2"))
                    .as("no commit reached the store while transport dropped").isEmpty();
            assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                    .as("nothing committed while transport dropped").isEmpty();
            assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).isEmpty();
        } finally {
            storeDropBeforeCommit.set(null);
        }
        JsonNode run = retryUntilAccepted("POST", path, null, key);
        assertThat(run.path("id").asText()).isEqualTo(runId);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).hasSize(1);
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                + " schedule_id = ? AND occurrence_key = ?", String.class, tenant, id, "manual:" + key))
                .isEqualTo("fired");
    }

    // projection: the schedule mirror's projection of an update is refused inside the journal
    // commit's own transaction, so the revision rolls back with it: neither the journal nor the
    // mirror moves past revision 1. After a restart, the retry under the same key commits
    // revision 2 once, and the journal and the mirror agree.
    private void projectionRefused() throws Exception {
        String session = createSession("projection");
        String id = create(session, "FG11B_PROJECTION", "0 0 1 1 *", "projection-base");
        refuse("projection", "UPDATE", "ma_schedule", "NEW.schedule_id = '" + id
                + "' AND NEW.definition_revision <> OLD.definition_revision", "NEW.definition_revision");
        Map<String, Object> update = Map.of("prompt", "FG11B_PROJECTION_TWO reply with FG11_DONE.");
        String path = "/v1/agent-automations/" + id;
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        assertUnknown(send("POST", path, update, "projection-update"));
        long remaining = deadline - System.nanoTime();
        assertThat(remaining).as("the original request window remains").isPositive();
        waiting().pollDelay(Duration.ZERO).atMost(Duration.ofNanos(remaining)).untilAsserted(() ->
                assertThat(refusedDetails("projection")).as("the store client's bounded retry")
                        .hasSizeGreaterThanOrEqualTo(STORE_ATTEMPTS).containsOnly("2"));
        assertThat(commands(session, "defineSchedule")).as("the rolled-back revision").hasSize(1);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
        assertThat(mirrorRevision(id)).isEqualTo(1);
        dropRefusal("projection");
        long generation = coldRestart(session);
        JsonNode revised = retryUntilAccepted("POST", path, update, "projection-update");
        assertThat(revised.path("definition_revision").asLong()).isEqualTo(2);
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "defineSchedule")).hasSize(2);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(2);
        assertThat(mirrorRevision(id)).isEqualTo(2);
    }

    // A Harness-side store failure reaches the caller as the operation's unknown outcome, never
    // as a refusal the caller would not retry.
    private static void assertUnknown(HttpResponse<String> response) {
        assertThat(response.statusCode()).as(response.body()).isEqualTo(503);
        assertThat(response.body()).contains("automation_operation_unknown");
    }

    // SIGKILLs the Harness and starts a cold one on the same port, and returns the Session's
    // writer generation before it; the next relay that reaches the Session reloads it.
    private long coldRestart(String session) throws Exception {
        long generation = writerGeneration(session);
        killHarness();
        startHarness();
        return generation;
    }

    private void killHarness() throws Exception {
        harness.descendants().forEach(ProcessHandle::destroyForcibly);
        harness.destroyForcibly();
        assertThat(harness.waitFor(20, TimeUnit.SECONDS)).as("the killed Harness exited").isTrue();
    }

    // Retries the same request, under the same key, until the reloaded Session answers it: the
    // dead writer's lease lapses first, and every attempt before that is the same operation.
    // Until it lapses the cold Harness's load is refused, and the public route answers that as
    // the retryable 503 managed_session_writer_conflict (see the design's Findings). A 409
    // would tell the caller to stop, so only 202 or 503 is accepted; a 503 that names a code
    // must name the writer conflict or the lost-answer code, which the cold restart can answer
    // before the dead writer's lease is observable. Any other coded 503 fails at once.
    private JsonNode retryUntilAccepted(String method, String path, Object body, String key) throws Exception {
        AtomicReference<HttpResponse<String>> accepted = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(90)).pollInterval(Duration.ofSeconds(1)).until(() -> {
            HttpResponse<String> response = send(method, path, body, key);
            assertThat(response.statusCode()).as(response.body()).isIn(202, 503);
            if (response.statusCode() == 503
                    && response.body().contains("\"code\":\"")) {
                assertThat(response.body()).containsAnyOf(
                        "managed_session_writer_conflict",
                        "automation_operation_unknown");
            }
            accepted.set(response);
            return response.statusCode() == 202;
        });
        return json.readTree(accepted.get().body());
    }

    private long mirrorRevision(String scheduleId) {
        return jdbc.queryForObject("SELECT definition_revision FROM ma_schedule WHERE tenant_id = ? AND"
                + " schedule_id = ?", Long.class, tenant, scheduleId);
    }

    // occurrence-insert: the scanner's record of the next slot is refused in MySQL. Nothing
    // fires while it is; once the refusal is dropped, that same slot, still timely, is recorded
    // and fires once. A later minute firing in its place would mean the slot was lost.
    private Clocked occurrenceInsert() throws Exception {
        String session = createSession("insert");
        String id = create(session, "FG11B_INSERT", "* * * * *", "insert-base");
        refuse("occurrence-insert", "INSERT", "ma_schedule_occurrence", "NEW.schedule_id = '" + id + "'",
                "NEW.occurrence_key");
        return () -> {
            awaitRefused("occurrence-insert", 2);
            List<String> refused = refusedDetails("occurrence-insert");
            assertThat(refused).as("every refusal is the one slot's record").containsOnly(refused.getFirst());
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && kind(operation, "fire_run")).as("fires while the record is refused").isEmpty();
            assertThat(occurrenceKeys(id)).isEmpty();
            dropRefusal("occurrence-insert");
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            assertThat(occurrence.get("occurrence_key")).as("the refused slot is the one that fired")
                    .isEqualTo(refused.getFirst());
            assertThat(((Number) occurrence.get("attempts")).intValue()).isZero();
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    1, 0);
            request("DELETE", "/v1/agent-automations/" + id, null, "insert-retire", 202);
        };
    }

    // occurrence-settle: the fire commits on the Harness, and settling its occurrence fired is
    // refused. The occurrence stays firing and is re-driven; every re-drive meets the same run,
    // and once the refusal drops it settles fired with one run chain and one model Turn.
    private Clocked occurrenceSettle() throws Exception {
        String session = createSession("settle");
        String id = create(session, "FG11B_SETTLE", "* * * * *", "settle-base");
        refuse("occurrence-settle", "UPDATE", "ma_schedule_occurrence", "NEW.schedule_id = '" + id
                + "' AND NEW.outcome = 'fired'", "NEW.occurrence_key");
        return () -> {
            awaitRefused("occurrence-settle", 2);
            List<String> refused = refusedDetails("occurrence-settle");
            assertThat(refused).as("every refusal is the one slot's settle").containsOnly(refused.getFirst());
            assertThat(jdbc.queryForList("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                    + " schedule_id = ?", String.class, tenant, id)).containsExactly("firing");
            dropRefusal("occurrence-settle");
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            assertThat(occurrence.get("occurrence_key")).isEqualTo(refused.getFirst());
            int attempts = ((Number) occurrence.get("attempts")).intValue();
            assertThat(attempts).as("re-drives").isGreaterThanOrEqualTo(2);
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    attempts + 1, 0);
            request("DELETE", "/v1/agent-automations/" + id, null, "settle-retire", 202);
        };
    }

    // watermark: the slot fires and settles, and the watermark advance after it is refused, so
    // every later tick derives the same slot again. Its recorded decision stands: one
    // occurrence and one fire, and the watermark moves once the refusal drops.
    private Clocked watermark() throws Exception {
        String session = createSession("watermark");
        String id = create(session, "FG11B_WATERMARK", "* * * * *", "watermark-base");
        refuse("watermark", "UPDATE", "ma_schedule", "NEW.schedule_id = '" + id
                + "' AND NOT (NEW.watermark_slot <=> OLD.watermark_slot)", "NEW.watermark_slot");
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            long slot = ((Number) occurrence.get("slot")).longValue();
            awaitRefused("watermark", 3);
            assertThat(occurrenceKeys(id)).containsExactly((String) occurrence.get("occurrence_key"));
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    1, 0);
            dropRefusal("watermark");
            waiting().atMost(Duration.ofSeconds(30)).until(() -> {
                Long watermark = jdbc.queryForObject("SELECT watermark_slot FROM ma_schedule WHERE tenant_id = ?"
                        + " AND schedule_id = ?", Long.class, tenant, id);
                return watermark != null && watermark >= slot;
            });
            request("DELETE", "/v1/agent-automations/" + id, null, "watermark-retire", 202);
        };
    }

    // revision-race: the scanner's fire of revision 1 is parked before the Harness while an
    // update commits revision 2. The Harness answers automation_revision_stale, and the scanner
    // re-pins the occurrence and fires revision 2: the slot fires once, never skipped. The
    // update lands as soon as the fire is parked, well inside the connector's request timeout:
    // a fire parked past it would be re-driven on its own.
    private Clocked revisionRace() throws Exception {
        String session = createSession("race");
        String id = create(session, "FG11B_RACE_ONE", "* * * * *", "race-base");
        Hold hold = hold("revision-race", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId")
                .asText()));
        var update = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                assertThat(hold.reached().await(150, TimeUnit.SECONDS)).as("the fire reached the relay").isTrue();
                return request("POST", "/v1/agent-automations/" + id, Map.of("prompt",
                        "FG11B_RACE_TWO reply with FG11_DONE."), "race-update", 202).path("definition_revision")
                        .asLong();
            } catch (Exception error) {
                throw new IllegalStateException(error);
            } finally {
                hold.release().countDown();
            }
        }, modelExecutor);
        return () -> {
            assertThat(update.get(150, TimeUnit.SECONDS)).isEqualTo(2);
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            String key = (String) occurrence.get("occurrence_key");
            var fires = operations.stream().filter(operation -> id.equals(operation.scheduleId())
                    && kind(operation, "fire_run") && key.equals(operation.occurrenceKey())).toList();
            assertThat(fires).extracting(Operation::status).containsExactly(409, 202);
            assertThat(fires).extracting(operation -> revisionOf(operation)).containsExactly(1L, 2L);
            assertOneRun(session, id, (String) occurrence.get("run_id"), key, 2, 0);
            assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                    && prompt.contains("Occurrence: " + key)).singleElement()
                    .satisfies(prompt -> assertThat(prompt).contains("FG11B_RACE_TWO"));
            request("DELETE", "/v1/agent-automations/" + id, null, "race-retire", 202);
        };
    }

    // revision-race-timeout: the scanner's first fire of revision 1 is parked past the
    // connector's 10 s request timeout while an update commits revision 2. The timed-out
    // fire defers and re-drives under revision 1 while the original request is still parked;
    // the re-drive meets 409 automation_revision_stale, re-pins the occurrence to revision 2
    // and fires once. Releasing the stale original work item afterwards leaves the settled
    // revision-2 run untouched: one run chain, one model Turn with revision 2's prompt.
    private Clocked revisionRaceTimeout() throws Exception {
        String session = createSession("race-timeout");
        String id = create(session, "FG11B_RACE_TIMEOUT_ONE", "* * * * *", "race-timeout-base");
        Hold hold = hold("revision-race-timeout", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId")
                .asText()));
        var interleaved = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                assertThat(hold.reached().await(150, TimeUnit.SECONDS))
                        .as("the first fire reached the relay").isTrue();
                long revised = request("POST", "/v1/agent-automations/" + id, Map.of("prompt",
                        "FG11B_RACE_TIMEOUT_TWO reply with FG11_DONE."), "race-timeout-update", 202)
                        .path("definition_revision").asLong();
                // Keep the original revision-1 work item parked past the connector's 10 s
                // request timeout until the scanner defers, re-drives under revision 1,
                // re-pins to revision 2, and settles the occurrence as fired.
                Map<String, Object> occurrence = awaitOccurrence(id, "fired");
                assertThat(((Number) occurrence.get("attempts")).intValue())
                        .as("the parked fire timed out and re-drove while still held")
                        .isGreaterThanOrEqualTo(1);
                return revised;
            } catch (Exception error) {
                throw new IllegalStateException(error);
            } finally {
                hold.release().countDown();
            }
        }, modelExecutor);
        return () -> {
            assertThat(interleaved.get(150, TimeUnit.SECONDS)).isEqualTo(2);
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            String key = (String) occurrence.get("occurrence_key");
            String runId = (String) occurrence.get("run_id");
            int attempts = ((Number) occurrence.get("attempts")).intValue();
            assertThat(attempts).as("timed-out fire re-drove").isGreaterThanOrEqualTo(1);
            // Wait for the released late revision-1 work item to drain off the poll loop
            // and be dropped by the Harness expiry guard without duplicating the run.
            waiting().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
                assertThat(activeHolds.get()).isZero();
                assertThat(releasedWorkItems).isEmpty();
                assertThat(Files.readString(temporary.resolve("harness.log")).lines())
                        .as("Harness skipped the expired original fire for %s", session)
                        .anyMatch(line -> line.contains("skipped expired request")
                                && line.contains("for Session " + session));
            });
            var fires = operations.stream().filter(operation -> id.equals(operation.scheduleId())
                    && kind(operation, "fire_run") && key.equals(operation.occurrenceKey())).toList();
            assertThat(fires).extracting(Operation::status).containsExactly(409, 202);
            assertThat(fires).extracting(operation -> revisionOf(operation)).containsExactly(1L, 2L);
            assertOneRun(session, id, runId, key, 2, 0);
            assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                    && prompt.contains("Occurrence: " + key)).singleElement()
                    .satisfies(prompt -> {
                        assertThat(prompt).contains("FG11B_RACE_TIMEOUT_TWO reply with FG11_DONE.");
                        assertThat(prompt).doesNotContain("FG11B_RACE_TIMEOUT_ONE reply with FG11_DONE.");
                    });
            request("DELETE", "/v1/agent-automations/" + id, null, "race-timeout-retire", 202);
        };
    }

    // receipt-claim: the create's request receipt is refused in MySQL before anything is
    // relayed. Nothing reaches the Harness, the caller is not told a refusal it would not retry,
    // and once the refusal drops the retry creates the definition once.
    private void receiptClaim() throws Exception {
        String session = createSession("claim");
        refuse("receipt-claim", "INSERT", "ma_request_receipt", "NEW.idempotency_key = 'receipt-claim'", "NULL");
        Map<String, Object> definition = definition(session, "FG11B_CLAIM", "0 0 1 1 *");
        HttpResponse<String> refused = send("POST", "/v1/agent-automations", definition, "receipt-claim");
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(500);
        assertThat(refusedCount("receipt-claim")).isPositive();
        assertThat(operations).filteredOn(operation -> kind(operation, "define_schedule")
                && operation.body().contains("FG11B_CLAIM")).as("relayed without a receipt").isEmpty();
        dropRefusal("receipt-claim");
        String id = request("POST", "/v1/agent-automations", definition, "receipt-claim", 202).path("id").asText();
        assertOperations(id, "define_schedule", 1, 0);
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    // receipt-settle: the Harness commits the definition and Spring's settle of the receipt is
    // refused. The retry finds the receipt claimed but unanswered, re-drives the same operation
    // id, and answers the committed revision 1 without committing again.
    private void receiptSettle() throws Exception {
        String session = createSession("receipt");
        refuse("receipt-settle", "UPDATE", "ma_request_receipt", "NEW.idempotency_key = 'receipt-settle'"
                + " AND NEW.result_json <> ''", "NULL");
        Map<String, Object> definition = definition(session, "FG11B_RECEIPT", "0 0 1 1 *");
        HttpResponse<String> refused = send("POST", "/v1/agent-automations", definition, "receipt-settle");
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(500);
        assertThat(refusedCount("receipt-settle")).isPositive();
        dropRefusal("receipt-settle");
        JsonNode created = request("POST", "/v1/agent-automations", definition, "receipt-settle", 202);
        String id = created.path("id").asText();
        assertThat(created.path("definition_revision").asLong()).isEqualTo(1);
        assertOperations(id, "define_schedule", 2, 0);
        assertThat(sameOperationId(id, "define_schedule")).isTrue();
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    private String create(String session, String marker, String cron, String key) throws Exception {
        return request("POST", "/v1/agent-automations", definition(session, marker, cron), key, 202).path("id")
                .asText();
    }

    private Hold hold(String name, Predicate<JsonNode> rule) {
        Hold hold = new Hold(rule, new CountDownLatch(1), new CountDownLatch(1));
        assertThat(holds.putIfAbsent(name, hold)).as(name).isNull();
        return hold;
    }

    private static boolean kind(Operation operation, String kind) {
        return kind.equals(operation.kind());
    }

    private long revisionOf(Operation operation) {
        try {
            return json.readTree(operation.body()).path("definitionRevision").asLong();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private List<String> occurrenceKeys(String scheduleId) {
        return jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                + " schedule_id = ? ORDER BY slot", String.class, tenant, scheduleId);
    }

    // FG9b's store refusal: a trigger refuses every write of this tenant that matches until it is
    // dropped, and the MyISAM row it writes first survives the rollback, so a case can count the
    // refusals and read what each one refused ({@code detail}, an expression over NEW).
    private void refuse(String name, String event, String table, String condition, String detail) {
        jdbc.execute("CREATE TABLE IF NOT EXISTS fg11b_fire (tenant_id VARCHAR(64) NOT NULL, case_name"
                + " VARCHAR(64) NOT NULL, detail VARCHAR(512) NULL, fired_at TIMESTAMP(6) NOT NULL DEFAULT"
                + " CURRENT_TIMESTAMP(6)) ENGINE = MyISAM");
        String trigger = "fg11b_" + UUID.randomUUID().toString().replace("-", "");
        assertThat(refusals.putIfAbsent(name, trigger)).as(name).isNull();
        jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE " + event + " ON " + table + " FOR EACH ROW BEGIN IF"
                + " NEW.tenant_id = '" + tenant + "' AND " + condition + " THEN INSERT INTO fg11b_fire (tenant_id,"
                + " case_name, detail) VALUES ('" + tenant + "', '" + name + "', " + detail + "); SIGNAL SQLSTATE"
                + " '45000' SET MESSAGE_TEXT = 'FG11B_" + name.toUpperCase().replace('-', '_') + "'; END IF; END");
    }

    private void dropRefusal(String name) {
        jdbc.execute("DROP TRIGGER IF EXISTS " + refusals.remove(name));
    }

    // Drops every trigger this test installed, each on its own so one failing drop leaves none of
    // the others on the shared fork's schema, then the refusal table they wrote to.
    private void dropRefusals() {
        if (jdbc == null) {
            return;
        }
        RuntimeException failure = null;
        try {
            for (String trigger : refusals.values()) {
                try {
                    jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
                } catch (RuntimeException error) {
                    if (failure == null) {
                        failure = error;
                    } else {
                        failure.addSuppressed(error);
                    }
                }
            }
            jdbc.execute("DROP TABLE IF EXISTS fg11b_fire");
        } finally {
            refusals.clear();
        }
        if (failure != null) {
            throw failure;
        }
    }

    private int refusedCount(String name) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM fg11b_fire WHERE tenant_id = ? AND case_name = ?",
                Integer.class, tenant, name);
    }

    private List<String> refusedDetails(String name) {
        return jdbc.queryForList("SELECT detail FROM fg11b_fire WHERE tenant_id = ? AND case_name = ? ORDER BY"
                + " fired_at", String.class, tenant, name);
    }

    private void awaitRefused(String name, int times) {
        waiting().atMost(Duration.ofSeconds(150)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(refusedCount(name)).as("%s refusals", name).isGreaterThanOrEqualTo(times);
        });
    }

    private boolean anySelected(String letter, String... names) {
        for (String name : names) {
            if (selected(letter, name)) {
                return true;
            }
        }
        return false;
    }

    private boolean selected(String letter, String name) {
        String selected = System.getProperty("qwen." + letter + ".case", "");
        return selected.isEmpty() || selected.equals(name);
    }

    private void arm(String name, Predicate<JsonNode> rule) {
        assertThat(armed.putIfAbsent(name, rule)).as(name).isNull();
    }

    private static boolean kind(JsonNode body, String kind) {
        return kind.equals(body.path("kind").asText());
    }

    private static String prompt(JsonNode body) {
        return body.path("definition").path("prompt").asText();
    }

    // A lost Harness answer reaches the caller as the operation's unknown outcome.
    private static void assertRefused(HttpResponse<String> response) {
        assertThat(response.statusCode()).as(response.body()).isEqualTo(503);
        assertThat(response.body()).contains("automation_operation_unknown");
    }

    private void assertOperations(String scheduleId, String kind, int total, int dropped) {
        var matching = operations.stream().filter(operation -> scheduleId.equals(operation.scheduleId())
                && kind.equals(operation.kind())).toList();
        assertThat(matching).as("%s operations for %s", kind, scheduleId).hasSize(total);
        assertThat(matching).filteredOn(Operation::dropped).hasSize(dropped);
    }

    private boolean sameOperationId(String scheduleId, String kind) throws Exception {
        var ids = new java.util.HashSet<String>();
        for (Operation operation : operations) {
            if (scheduleId.equals(operation.scheduleId()) && kind.equals(operation.kind())) {
                ids.add(json.readTree(operation.body()).path("operationId").asText());
            }
        }
        return ids.size() == 1;
    }

    // One occurrence, one run chain: the fires the Harness saw for it (the dropped one and its
    // re-drive), its two fire revisions and its settle committed once, one accepted input and
    // one model Turn. Everything is scoped to this occurrence: a later slot of an every-minute
    // definition, due while the other cases run, is a run of its own.
    private void assertOneRun(String session, String scheduleId, String runId, String occurrenceKey,
            int fires, int dropped) throws Exception {
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        var fired = operations.stream().filter(operation -> scheduleId.equals(operation.scheduleId())
                && "fire_run".equals(operation.kind()) && occurrenceKey.equals(operation.occurrenceKey())).toList();
        // A negative count asks only that the occurrence was fired at least once: a crash
        // case cannot know how many transient refusals its re-drive met first.
        if (fires < 0) {
            assertThat(fired).as("fires of %s", occurrenceKey).isNotEmpty();
        } else {
            assertThat(fired).as("fires of %s", occurrenceKey).hasSize(fires);
        }
        assertThat(fired).filteredOn(Operation::dropped).hasSize(dropped);
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(recordRevision(session, "automation_run", runId)).isEqualTo(3);
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + scheduleId)
                && prompt.contains("Occurrence: " + occurrenceKey)).hasSize(1);
        Map<String, Object> occurrence = jdbc.queryForMap("SELECT outcome, run_id FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, scheduleId,
                occurrenceKey);
        assertThat(occurrence).containsEntry("outcome", "fired").containsEntry("run_id", runId);
    }

    private Map<String, Object> awaitOccurrence(String scheduleId, String outcome) {
        AtomicReference<Map<String, Object>> found = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(150)).until(() -> {
            var rows = jdbc.queryForList("SELECT occurrence_key, slot, outcome, reason, attempts, run_id FROM"
                    + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key LIKE"
                    + " 'schedule:%' ORDER BY slot", tenant, scheduleId);
            if (rows.isEmpty() || "firing".equals(rows.getFirst().get("outcome"))) {
                return false;
            }
            found.set(rows.getFirst());
            return true;
        });
        assertThat(found.get()).as("the first slot of %s", scheduleId).containsEntry("outcome", outcome);
        return found.get();
    }

    private List<String> commands(String session, String operation) {
        return jdbc.queryForList("SELECT CAST(command_id AS CHAR) FROM ma_session_journal_tx WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = ? ORDER BY journal_revision", String.class, tenant, session,
                operation);
    }

    // The event ids of one kind the Session's journal committed.
    private List<String> events(String session, String kind) throws Exception {
        var ids = new ArrayList<String>();
        for (byte[] record : jdbc.queryForList("SELECT record_bytes FROM ma_session_journal_tx WHERE tenant_id"
                + " = ? AND session_id = ? ORDER BY journal_revision", byte[].class, tenant, session)) {
            for (String line : new String(record, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode entry = json.readTree(line);
                if ("managed_session_event_v1".equals(entry.path("subtype").asText())
                        && kind.equals(entry.path("managedSession").path("kind").asText())) {
                    ids.add(entry.path("managedSession").path("eventId").asText());
                }
            }
        }
        return ids;
    }

    private long recordRevision(String session, String domain, String recordId) {
        return jdbc.queryForObject("SELECT revision FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = ? AND record_id = ?", Long.class, tenant, session, domain, recordId);
    }

    private Map<String, Object> definition(String session, String marker, String cron) {
        return Map.of("session_id", session, "goal", marker, "cron", cron, "timezone", "UTC",
                "prompt", marker + " reply with FG11_DONE.");
    }

    private String runState(String runId) {
        List<String> states = jdbc.queryForList("SELECT task_state FROM ma_session_record WHERE tenant_id = ?"
                + " AND domain = 'automation_run' AND record_id = ?", String.class, tenant, runId);
        return states.isEmpty() ? null : states.getFirst();
    }

    private JsonNode automationRunRecord(String session, String runId) throws IOException {
        byte[] bytes = jdbc.queryForObject("SELECT u.inline_bytes FROM ma_session_record r"
                        + " JOIN ma_resource u ON u.resource_id = r.record_resource_id"
                        + " AND u.tenant_id = r.tenant_id AND u.session_id = r.session_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ? AND r.domain = 'automation_run'"
                        + " AND r.record_id = ?",
                byte[].class, tenant, session, runId);
        assertThat(bytes).as("committed automation_run body for %s", runId).isNotNull();
        return json.readTree(bytes);
    }

    // FG11d: a definition created disabled records no fired occurrence and no
    // run across two due slots, and the first slot after enabling fires once.
    @Test
    @Timeout(600)
    void fg11dDisabledSpanNeverFiresOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("disable");
        Map<String, Object> body = new java.util.LinkedHashMap<>(
                definition(session, "FG11D_DISABLE", "* * * * *"));
        body.put("enabled", false);
        String id = request("POST", "/v1/agent-automations", body, "fg11d-base", 202).path("id").asText();
        long disabledAt = System.currentTimeMillis();
        // Two minute boundaries pass while the definition is disabled.
        waiting().atMost(Duration.ofSeconds(200)).until(() -> System.currentTimeMillis()
                >= (disabledAt / 60_000 + 2) * 60_000 + 5_000);
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND outcome = 'fired'", String.class, tenant, id))
                .as("no slot fires while disabled").isEmpty();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("no run while disabled").isEmpty();
        long enabledAt = System.currentTimeMillis();
        request("POST", "/v1/agent-automations/" + id, Map.of("enabled", true), "fg11d-enable", 202);
        Map<String, Object> fired = awaitOccurrence(id, "fired");
        assertThat(fired).as("the first slot after enabling fires").containsEntry("outcome", "fired");
        // A dropped re-arm back-fills the disabled span instead of arming now.
        assertThat(((Number) fired.get("slot")).longValue())
                .as("the fired slot is not older than the enable").isGreaterThanOrEqualTo(enabledAt);
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND outcome = 'fired'", String.class, tenant, id))
                .as("exactly one fired slot after enabling").hasSize(1);
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("exactly one run after enabling").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-retire", 202);
    }

    // FG11e: the run's task event feed and the public Session stream are both
    // cut while the wake Turn is held — after the fire, before the settle —
    // and resumed from the last position each reader saw once the run has
    // settled. Each reader's prefix and resumed suffix is that stream's
    // committed journal, item for item: a resume that restarts below its
    // cursor repeats an item, and one that starts past it loses one.
    @Test
    @Timeout(600)
    void fg11eStreamsResumeAcrossTheSettleOnMySql() throws Exception {
        // A stream the case cut stays open server-side until its next write
        // fails, holding Spring's graceful shutdown for its whole 30 s window;
        // a short heartbeat is that write.
        springExtras.add("--qwen.managed-agent.events.heartbeat-interval=2s");
        boot("fg11e");
        String session = createSession("stream-gap");
        String id = create(session, "FG11A_HOLD", "0 0 1 1 *", "fg11e-stream-base");
        SessionStream cutStream = new SessionStream(session, 0);
        List<String> beforeFire = settledSessionLedger(session);
        cutStream.awaitThrough(beforeFire.size());
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11e-stream-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11e-stream-run")));
        String task = automationTask(session);
        // One event per page, so every page boundary the cut reader crossed is
        // a cursor it resumed from.
        List<JsonNode> taskPrefix = new ArrayList<>();
        String taskCut = taskEvents(session, task, null, taskPrefix);
        cutStream.abort();
        // Read the position only once the reader stopped: a frame read after
        // it would be replayed on resume and count as a duplicate.
        long sessionCut = cutStream.lastSequence();
        assertThat(taskPrefix).as("the held run committed task events before the cut").isNotEmpty();
        assertThat(taskPrefix).extracting(event -> event.path("state").asText())
                .as("the cut lands before the settle").doesNotContain("completed", "failed", "cancelled");
        heldModel.countDown();
        waiting().atMost(Duration.ofSeconds(120)).until(() -> "completed".equals(runState(run)));

        List<JsonNode> taskSuffix = new ArrayList<>();
        taskEvents(session, task, taskCut, taskSuffix);
        List<JsonNode> taskView = new ArrayList<>(taskPrefix);
        taskView.addAll(taskSuffix);
        List<String> taskLedger = taskLedger(session, task);
        assertThat(taskLedger.stream().map(row -> Long.parseLong(row.split(" ")[0])).toList())
                .as("the task journal itself has no gap").isEqualTo(LongStream
                        .rangeClosed(1, taskLedger.size()).boxed().toList());
        assertThat(taskView.stream().map(this::servedTaskEvent).toList())
                .as("the cut prefix and the resumed suffix are the task journal").isEqualTo(taskLedger);
        assertThat(taskView).extracting(event -> event.path("state").asText())
                .as("one terminal state, last").endsWith("completed")
                .filteredOn(state -> List.of("completed", "failed", "cancelled").contains(state)).hasSize(1);
        List<JsonNode> again = new ArrayList<>();
        taskEvents(session, task, taskCut, again);
        assertThat(again).as("a second resume from the same cursor serves the same suffix")
                .isEqualTo(taskSuffix);

        // The precondition the Session arm's automation content waits on
        // (#13598 round 1): the fire and settle add nothing to the Session's
        // public journal, so this arm gates the resume across that window,
        // not the run's own output. A projection that starts carrying the run
        // reddens this line, and the expectation moves with it.
        assertThat(settledSessionLedger(session)).as("the run adds no event to the Session stream")
                .isEqualTo(beforeFire);
        // A public Turn after the settle gives the resumed reader a tail to
        // reach, so the wait ends on a committed row rather than a timeout.
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type",
                "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text",
                        "FG11E_TAIL"))), "fg11e-stream-tail", 202);
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).containsExactly("COMPLETED"));
        SessionStream resumed = new SessionStream(session, sessionCut);
        resumed.awaitThrough(settledSessionLedger(session).size());
        resumed.abort();
        List<JsonNode> sessionView = new ArrayList<>(cutStream.frames);
        sessionView.addAll(resumed.frames);
        List<Long> sequences = sessionView.stream().map(frame -> frame.path("sequence").asLong()).toList();
        assertThat(sequences).as("the Session view: no gap, no duplicate").isEqualTo(LongStream
                .rangeClosed(1, sequences.size()).boxed().toList());
        assertThat(sessionView.stream().map(frame -> frame.path("sequence").asLong() + " "
                + frame.path("event_id").asText() + " " + frame.path("type").asText()).toList())
                .as("the Session frames are its journal").isEqualTo(sessionLedger(session).stream()
                        .limit(sessionView.size()).toList());

        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(run + ":"))
                .as("the run settled once").containsExactly(run + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: manual:fg11e-stream-run"))
                .as("one model Turn for the occurrence").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-stream-retire", 202);
        assertNoModelFailure();
    }

    // FG11e: the run list is paged newest first while a run is inserted
    // between the pages. The cursor names the last row the first page served,
    // so the second page continues below it: no row repeats, none is skipped,
    // and the inserted run appears only on a fresh first page.
    @Test
    @Timeout(600)
    void fg11eRunListCursorHoldsAcrossAnInsertOnMySql() throws Exception {
        boot("fg11e");
        String session = createSession("run-list");
        String id = create(session, "FG11E_LIST", "0 0 1 1 *", "fg11e-list-base");
        String first = completedRun(id, "fg11e-list-1");
        String second = completedRun(id, "fg11e-list-2");
        String third = completedRun(id, "fg11e-list-3");
        JsonNode head = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2", null, null, 200);
        assertThat(runIds(head)).as("the first page, newest first").containsExactly(third, second);
        assertThat(head.path("has_more").asBoolean()).as("the first page has more").isTrue();
        String cursor = head.path("next_cursor").asText();
        String inserted = completedRun(id, "fg11e-list-4");
        JsonNode rest = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2&cursor=" + cursor, null,
                null, 200);
        assertThat(runIds(rest)).as("the cursor continues below the first page across the insert")
                .containsExactly(first);
        assertThat(rest.path("has_more").asBoolean()).as("the walk ends on the oldest run").isFalse();
        List<String> walk = new ArrayList<>();
        String next = "";
        do {
            JsonNode page = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2"
                    + (next.isEmpty() ? "" : "&cursor=" + next), null, null, 200);
            walk.addAll(runIds(page));
            next = page.path("has_more").asBoolean() ? page.path("next_cursor").asText() : "";
        } while (!next.isEmpty());
        assertThat(walk).as("a fresh walk sees the insert at the head and every run once")
                .containsExactly(inserted, third, second, first);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("one model Turn per run").hasSize(4);
        // The runs settle one after another, so the journal holds one settle
        // per run, in that order, and nothing more.
        assertThat(commands(session, "settleRun")).as("each run settled once")
                .containsExactly(first + ":3", second + ":3", third + ":3", inserted + ":3");
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-list-retire", 202);
        assertNoModelFailure();
    }

    // FG11e (issue #15750): the task event stream's durable retention floor and
    // 409 cursor_expired contract on both public and WebShell read paths.
    // Expiring a prefix pins replay_floor_sequence on the TASK event-stream row:
    // strictly below the floor refuses with 409 cursor_expired (and omits
    // Session replay_floor_sequence / snapshot_through_sequence because task
    // cursors are opaque), equality at the floor is valid, reading without after
    // recovers from the floor, and the floor survives an empty retained set.
    @Test
    @Timeout(600)
    void fg11eTaskStreamCursorExpiredOnMySql() throws Exception {
        boot("fg11e");
        String session = createSession("task-cursor-expired");
        String id = create(session, "FG11E_TASK_EXPIRE", "0 0 1 1 *", "fg11e-task-expire-base");
        String run = completedRun(id, "fg11e-task-expire-run");
        String task = automationTask(session);

        List<JsonNode> initial = new ArrayList<>();
        String tailCursor = taskEvents(session, task, null, initial);
        assertThat(initial).extracting(event -> event.path("state").asText())
                .as("settled automation task journal").containsExactly("pending", "running", "completed");
        String cursor1 = initial.get(0).path("cursor").asText();
        String cursor2 = initial.get(1).path("cursor").asText();
        String cursor3 = initial.get(2).path("cursor").asText();
        assertThat(tailCursor).isEqualTo(cursor3);

        ManagedTaskEventStore taskEvents = spring.getBean(ManagedTaskEventStore.class);
        assertThat(taskEvents.expireThrough(tenant, session, task, 2L))
                .as("retention floor advanced through sequence 2").isEqualTo(2L);

        // Public route: strictly below floor -> 409 cursor_expired (opaque cursor error).
        JsonNode publicExpired = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events?after=" + cursor1, null, null, 409);
        assertOpaqueTaskCursorExpired(publicExpired, "public partial expiry");
        // WebShell route: strictly below floor -> 409 cursor_expired.
        JsonNode webShellExpired = request("POST", "/api/agent/web-shell/v1/tasks/events/query",
                Map.of("sessionId", session, "taskId", task, "after", cursor1, "limit", 10), null, 409);
        assertOpaqueTaskCursorExpired(webShellExpired, "webshell partial expiry");

        // Equality at the floor is valid on both public and WebShell routes.
        JsonNode publicAtFloor = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events?after=" + cursor2, null, null, 200);
        assertThat(publicAtFloor.path("data")).hasSize(1);
        assertThat(publicAtFloor.path("data").path(0).path("state").asText()).isEqualTo("completed");
        assertThat(publicAtFloor.path("has_more").asBoolean()).isFalse();
        assertThat(publicAtFloor.path("next_cursor").asText()).isEqualTo(cursor3);

        JsonNode webShellAtFloor = request("POST", "/api/agent/web-shell/v1/tasks/events/query",
                Map.of("sessionId", session, "taskId", task, "after", cursor2, "limit", 10), null, 200);
        assertThat(webShellAtFloor.path("data")).hasSize(1);
        assertThat(webShellAtFloor.path("data").path(0).path("state").asText()).isEqualTo("completed");
        assertThat(webShellAtFloor.path("hasMore").asBoolean()).isFalse();
        assertThat(webShellAtFloor.path("nextCursor").asText()).isEqualTo(cursor3);

        // Recovery read without after starts from the floor and yields the retained suffix.
        JsonNode publicRecovery = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events", null, null, 200);
        assertThat(publicRecovery.path("data")).hasSize(1);
        assertThat(publicRecovery.path("data").path(0).path("state").asText()).isEqualTo("completed");
        assertThat(publicRecovery.path("next_cursor").asText()).isEqualTo(cursor3);

        // Expiring through the committed tail leaves zero retained events; the durable floor
        // still refuses strictly older cursors and accepts equality / recovery without after.
        assertThat(taskEvents.expireThrough(tenant, session, task, 3L))
                .as("retention floor advanced through tail sequence 3").isEqualTo(3L);
        assertThat(taskLedger(session, task)).as("retained task events are empty").isEmpty();

        assertOpaqueTaskCursorExpired(request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events?after=" + cursor2, null, null, 409), "public full expiry");
        assertOpaqueTaskCursorExpired(request("POST", "/api/agent/web-shell/v1/tasks/events/query",
                Map.of("sessionId", session, "taskId", task, "after", cursor2, "limit", 10), null, 409),
                "webshell full expiry");

        JsonNode publicEmptyAtFloor = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events?after=" + cursor3, null, null, 200);
        assertThat(publicEmptyAtFloor.path("data")).isEmpty();
        assertThat(publicEmptyAtFloor.path("has_more").asBoolean()).isFalse();
        assertThat(publicEmptyAtFloor.path("next_cursor").asText()).isEqualTo(cursor3);

        JsonNode publicEmptyRecovery = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task
                + "/events", null, null, 200);
        assertThat(publicEmptyRecovery.path("data")).isEmpty();
        assertThat(publicEmptyRecovery.path("has_more").asBoolean()).isFalse();
        assertThat(publicEmptyRecovery.path("next_cursor").asText()).isEqualTo(cursor3);

        JsonNode webShellEmptyAtFloor = request("POST", "/api/agent/web-shell/v1/tasks/events/query",
                Map.of("sessionId", session, "taskId", task, "after", cursor3, "limit", 10), null, 200);
        assertThat(webShellEmptyAtFloor.path("data")).isEmpty();
        assertThat(webShellEmptyAtFloor.path("hasMore").asBoolean()).isFalse();
        assertThat(webShellEmptyAtFloor.path("nextCursor").asText()).isEqualTo(cursor3);

        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(run + ":"))
                .as("the run settled once").containsExactly(run + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: manual:fg11e-task-expire-run"))
                .as("one model Turn for the occurrence").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-task-expire-retire", 202);
        assertNoModelFailure();
    }

    // FG11e (issue #15750): delivery gap via a frame-dropping SSE relay, floor-crossing
    // projection fallback with both current and lagging message projections, and permanent
    // projection-gap healing on real MySQL while an automation run settles once.
    @Test
    @Timeout(600)
    void fg11eDeliveryGapAndProjectionFallbackOnMySql() throws Exception {
        springExtras.add("--qwen.managed-agent.events.heartbeat-interval=2s");
        springExtras.add("--qwen.managed-agent.events.replay-floor-enabled=false");
        boot("fg11e");
        String session = createSession("journal-gaps");
        String id = create(session, "FG11E_GAP", "0 0 1 1 *", "fg11e-gap-base");
        String run = completedRun(id, "fg11e-gap-run");

        // Turn 1 populates the Session's public event journal and message projection.
        submitCompletedPublicTurn(session, "FG11E_GAP_T1", "fg11e-gap-t1", 1);
        List<String> turn1Ledger = settledSessionLedger(session);
        long turn1Tail = turn1Ledger.size();
        assertThat(turn1Tail).as("Turn 1 committed enough public events for a mid-stream drop")
                .isGreaterThanOrEqualTo(4L);
        ManagedAgentStore agentStore = spring.getBean(ManagedAgentStore.class);
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(
                agentStore.findReplayWindow(tenant, session).snapshotThroughSequence())
                .as("message projection covers Turn 1").isEqualTo(turn1Tail));

        // 1. Delivery gap: a frame-dropping relay drops sequence 2 while keeping every other
        // sequence intact. The consumer detects the jump (3 != 2), does not absorb sequence 3,
        // reconnects with Last-Event-ID=1, and recovers the exact contiguous journal 1..turn1Tail.
        try (SseFrameDropRelay dropRelay = new SseFrameDropRelay(2L)) {
            GapObservation gap = readSessionUntilGap(dropRelay.uri(), session, 0L);
            assertThat(dropRelay.droppedCount()).as("relay dropped exactly one SSE frame").isEqualTo(1);
            assertThat(gap.expectedSequence()).as("missing sequence detected").isEqualTo(2L);
            assertThat(gap.jumpedSequence()).as("jumped frame carried untouched sequence").isEqualTo(3L);
            assertThat(gap.prefix()).extracting(frame -> frame.path("sequence").asLong())
                    .as("only contiguous pre-gap frames were accepted").containsExactly(1L);

            SessionStream recovered = new SessionStream(session, 1L);
            recovered.awaitThrough(turn1Tail);
            recovered.abort();
            List<JsonNode> combined = new ArrayList<>(gap.prefix());
            combined.addAll(recovered.frames);
            assertThat(combined).extracting(frame -> frame.path("sequence").asLong())
                    .as("recovered delivery-gap view has no gap and no duplicate")
                    .isEqualTo(LongStream.rangeClosed(1, turn1Tail).boxed().toList());
            assertThat(combined.stream().map(frame -> frame.path("sequence").asLong() + " "
                    + frame.path("event_id").asText() + " " + frame.path("type").asText()).toList())
                    .as("recovered delivery-gap frames match the committed ledger").isEqualTo(turn1Ledger);
        }

        // 2. Floor-crossing projection fallback with a CURRENT projection (covered == last_sequence).
        ReplayWindow window = agentStore.advanceReplayFloor(tenant, session, Long.MAX_VALUE);
        assertThat(window.floorSequence()).as("replay floor advanced to Turn 1 tail").isEqualTo(turn1Tail);
        assertThat(window.snapshotThroughSequence()).isEqualTo(turn1Tail);

        JsonNode freshExpired = request("GET", "/v1/agents/sessions/" + session + "/events?after=0",
                null, null, 409);
        assertThat(freshExpired.path("error").path("code").asText()).isEqualTo("cursor_expired");
        assertThat(freshExpired.path("error").path("replay_floor_sequence").asLong()).isEqualTo(turn1Tail);
        assertThat(freshExpired.path("error").path("snapshot_through_sequence").asLong()).isEqualTo(turn1Tail);

        JsonNode freshResync = readResyncFrame(session, 0L);
        assertThat(freshResync.path("session_id").asText()).isEqualTo(session);
        assertThat(freshResync.path("replay_floor_sequence").asLong()).isEqualTo(turn1Tail);
        assertThat(freshResync.path("snapshot_through_sequence").asLong()).isEqualTo(turn1Tail);

        JsonNode freshItems = request("GET", "/v1/agents/sessions/" + session + "/items", null, null, 200);
        assertThat(freshItems.path("snapshot_through_sequence").asLong()).isEqualTo(turn1Tail);
        assertThat(freshItems.path("data")).as("current projection exposes Turn 1 items").isNotEmpty();
        assertThat(request("GET", "/v1/agents/sessions/" + session + "/events?after=" + turn1Tail,
                null, null, 200).path("data")).as("floor itself is a readable cursor").isEmpty();

        // 3. Floor-crossing projection fallback with a LAGGING projection (last_sequence > covered == floor).
        materializerHold = SchedulerHold.hold(spring.getBean("messageMaterializerScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(60));
        submitCompletedPublicTurn(session, "FG11E_GAP_T2", "fg11e-gap-t2", 2);
        List<String> turn2Ledger = settledSessionLedger(session);
        long turn2Tail = turn2Ledger.size();
        assertThat(turn2Tail).as("Turn 2 advanced last_sequence past covered_sequence")
                .isGreaterThan(turn1Tail);
        ReplayWindow laggingWindow = agentStore.findReplayWindow(tenant, session);
        assertThat(laggingWindow.floorSequence()).isEqualTo(turn1Tail);
        assertThat(laggingWindow.snapshotThroughSequence())
                .as("projection stays lagging while materializer is held").isEqualTo(turn1Tail);

        JsonNode staleExpired = request("GET", "/v1/agents/sessions/" + session + "/events?after=0",
                null, null, 409);
        assertThat(staleExpired.path("error").path("code").asText()).isEqualTo("cursor_expired");
        assertThat(staleExpired.path("error").path("replay_floor_sequence").asLong()).isEqualTo(turn1Tail);
        assertThat(staleExpired.path("error").path("snapshot_through_sequence").asLong()).isEqualTo(turn1Tail);

        JsonNode staleResync = readResyncFrame(session, 0L);
        assertThat(staleResync.path("session_id").asText()).isEqualTo(session);
        assertThat(staleResync.path("replay_floor_sequence").asLong()).isEqualTo(turn1Tail);
        assertThat(staleResync.path("snapshot_through_sequence").asLong()).isEqualTo(turn1Tail);

        // While unprojected events sit ahead of covered_sequence, a fresh forward /items read
        // fails closed with 503 message_projection_pending rather than serving a stale tail as
        // complete, while resuming SSE from snapshot_through_sequence delivers Turn 2 contiguously.
        JsonNode pendingItems = request("GET", "/v1/agents/sessions/" + session + "/items", null, null, 503);
        assertThat(pendingItems.path("error").path("code").asText()).isEqualTo("message_projection_pending");
        long resumeFrom = staleResync.path("snapshot_through_sequence").asLong();
        assertThat(resumeFrom).isEqualTo(turn1Tail);
        SessionStream tailAfterFallback = new SessionStream(session, resumeFrom);
        tailAfterFallback.awaitThrough(turn2Tail);
        tailAfterFallback.abort();
        assertThat(tailAfterFallback.frames).extracting(frame -> frame.path("sequence").asLong())
                .as("continuation after lagging fallback delivers Turn 2 suffix contiguously")
                .isEqualTo(LongStream.rangeClosed(turn1Tail + 1, turn2Tail).boxed().toList());
        assertThat(tailAfterFallback.frames.stream().map(frame -> frame.path("sequence").asLong() + " "
                + frame.path("event_id").asText() + " " + frame.path("type").asText()).toList())
                .isEqualTo(turn2Ledger.subList((int) turn1Tail, (int) turn2Tail));

        // 4. Permanent projection gap: Turn 2's turn.completed event is missing from ma_public_event
        // ahead of covered_sequence while Turn 2 is COMPLETED and real Turn 3 appends after the gap.
        // Releasing the materializer must heal past the gap, settle Turn 2's stranded in_progress
        // message row to failed, and materialize Turn 3 as completed through Turn 3's tail.
        String turn2Id = jdbc.queryForObject(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY id DESC LIMIT 1",
                String.class, tenant, session);
        Long missingCompletedSeq = jdbc.queryForObject(
                "SELECT sequence_id FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND turn_id = ?"
                        + " AND event_type = 'turn.completed'",
                Long.class, tenant, session, turn2Id);
        assertThat(missingCompletedSeq).as("Turn 2 committed a turn.completed row strictly above covered")
                .isNotNull().isGreaterThan(turn1Tail);
        assertThat(jdbc.update("DELETE FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND stream_kind = 'SESSION' AND stream_id = '' AND sequence_id = ?",
                tenant, session, missingCompletedSeq)).isEqualTo(1);

        submitCompletedPublicTurn(session, "FG11E_GAP_T3", "fg11e-gap-t3", 3);
        String turn3Id = jdbc.queryForObject(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY id DESC LIMIT 1",
                String.class, tenant, session);
        assertThat(turn3Id).isNotEqualTo(turn2Id);
        long turn3Tail = jdbc.queryForObject(
                "SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, tenant, session);
        assertThat(turn3Tail).isGreaterThan(missingCompletedSeq);

        materializerHold.countDown();
        materializerHold = null;
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(
                agentStore.findReplayWindow(tenant, session).snapshotThroughSequence())
                .as("materializer healed past the permanent gap to Turn 3 tail").isEqualTo(turn3Tail));

        List<String> turn2AssistantStatuses = jdbc.queryForList(
                "SELECT item_status FROM ma_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND item_role = 'assistant'",
                String.class, tenant, session, turn2Id);
        assertThat(turn2AssistantStatuses)
                .as("Turn 2 assistant item settled to failed instead of staying in_progress")
                .isNotEmpty().allMatch("failed"::equals);
        List<String> turn3AssistantStatuses = jdbc.queryForList(
                "SELECT item_status FROM ma_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND item_role = 'assistant'",
                String.class, tenant, session, turn3Id);
        assertThat(turn3AssistantStatuses)
                .as("Turn 3 post-gap assistant item materialized completed")
                .isNotEmpty().allMatch("completed"::equals);
        JsonNode healedItems = request("GET", "/v1/agents/sessions/" + session + "/items", null, null, 200);
        assertThat(healedItems.path("snapshot_through_sequence").asLong()).isEqualTo(turn3Tail);

        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(run + ":"))
                .as("the automation run settled once").containsExactly(run + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: manual:fg11e-gap-run"))
                .as("one model Turn for the automation occurrence").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-gap-retire", 202);
        assertNoModelFailure();
    }

    // FG11e (issue #15750): lost activation after a wake claim. An automation fire commits its
    // dispatch and wake input durably, the Harness is SIGKILLed before reading the commit reply,
    // and after the dead writer's lease lapses, TransportWakeActivator claims wake_covered_sequence
    // on MySQL and drops the load (Outcome.DROPPED; redelivery returns Outcome.DUPLICATE).
    // With the automation scanner still held, a replacement Harness starts and SQL WakeRecovery
    // independently recovers the committed unconsumed input, running the wake Turn once and
    // settling the run completed once while wake_covered_sequence remains a dedup watermark only.
    @Test
    @Timeout(600)
    void fg11eLostActivationAfterWakeClaimRecoversViaSqlOnMySql() throws Exception {
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        springExtras.add("--qwen.managed-agent.wake-recovery.scan-delay=1s");
        storeRelayed = true;
        boot("fg11e");
        String session = createSession("lost-wake-claim");
        String id = create(session, "FG11E_LOST_CLAIM", "0 0 1 1 *", "fg11e-lost-claim-base");

        // Hold both the automation scanner and SQL WakeRecovery across the crash and claim so
        // WakeRecovery cannot scan before wake_covered_sequence commits, and only SQL WakeRecovery
        // (not an automation scanner redrive) recovers the committed wake input afterward.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(60));
        wakeHold = SchedulerHold.hold(spring.getBean("wakeRecoveryScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(60));
        String key = "fg11e-lost-claim-run";
        String occurrenceKey = "manual:" + key;
        String runId = AutomationLedgerStore.automationRunId(id, occurrenceKey);
        Hold afterDispatch = storeAfterHold("lost-claim-dispatch",
                body -> (runId + ":2").equals(body.path("commandId").asText()));
        var answer = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                return send("POST", "/v1/agent-automations/" + id + "/runs", null, key);
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }, modelExecutor);
        assertThat(afterDispatch.reached().await(90, TimeUnit.SECONDS))
                .as("revision 2 committed in MySQL before reply reached Harness").isTrue();
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("intent and dispatch both committed").containsExactly(runId + ":1", runId + ":2");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .as("automation wake input is durably committed").containsExactly(runId + ":input:accepted");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("no model Turn ran before Harness crash").isEmpty();

        long generation = writerGeneration(session);
        killHarness();
        afterDispatch.release().countDown();
        assertUnknown(answer.get(90, TimeUnit.SECONDS));

        TransportConsumerStore consumerStore = new JdbcTransportConsumerStore(jdbc);
        AtomicReference<TransportConsumerStore.WakeFence> unowned = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> {
            var fence = consumerStore.wakeFence(tenant, session);
            if (fence.isPresent() && fence.get().open() && !fence.get().liveWriter()) {
                unowned.set(fence.get());
                return true;
            }
            return false;
        });
        TransportConsumerStore.WakeFence fence = unowned.get();
        long committedSequence = fence.committedSequence();
        assertThat(committedSequence).as("committed journal sequence includes the wake input").isPositive();

        // Claim the wake watermark via TransportWakeActivator with a closed load pool so the
        // claim commits durably in MySQL while the activation load itself is dropped.
        TransportWakeActivator activator = new TransportWakeActivator(consumerStore, availableHarnessStub(),
                ignored -> {});
        activator.close();
        ManagedEventEnvelope wakeEnvelope = new ManagedEventEnvelope(1, session, tenant, fence.workspaceId(),
                ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, committedSequence,
                "evt-wake-" + committedSequence, ManagedEventEnvelopes.KIND_WAKE_REQUESTED,
                System.currentTimeMillis(), new ManagedEventEnvelope.PayloadRef("sha256:" + "0".repeat(64)));
        assertThat(activator.onWake(wakeEnvelope))
                .as("first wake notice commits claim watermark then drops activation")
                .isEqualTo(TransportWakeActivator.Outcome.DROPPED);
        assertThat(jdbc.queryForObject("SELECT wake_covered_sequence FROM ma_event_stream"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, tenant, session))
                .as("wake_covered_sequence durably advanced to the claimed sequence")
                .isEqualTo(committedSequence);
        assertThat(activator.onWake(wakeEnvelope))
                .as("redelivered wake at the claimed watermark is deduped")
                .isEqualTo(TransportWakeActivator.Outcome.DUPLICATE);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("dropped activation never reached the model").isEmpty();

        // Start a replacement Harness while both holds remain active, then release only
        // wakeHold: SQL WakeRecovery must run after wake_covered_sequence is already committed
        // and recover the unconsumed automation wake input without any scanner redrive.
        startHarness();
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("no model Turn ran before SQL WakeRecovery was released").isEmpty();
        wakeHold.countDown();
        wakeHold = null;
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(writerGeneration(session)).as("replacement Harness took over via SQL wake recovery")
                .isGreaterThan(generation);
        assertThat(jdbc.queryForObject("SELECT wake_covered_sequence FROM ma_event_stream"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, tenant, session))
                .as("wake_covered_sequence stays at least the claimed sequence (never treated as progress)")
                .isGreaterThanOrEqualTo(committedSequence);
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("the recovered run settled once").containsExactly(runId + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: " + occurrenceKey))
                .as("one model Turn ran for the occurrence").hasSize(1);

        scannerHold.countDown();
        scannerHold = null;
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "fired".equals(jdbc.queryForObject(
                "SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND occurrence_key = ?", String.class, tenant, id, occurrenceKey)));
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("scanner reconciliation never runs or settles a second time").containsExactly(runId + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: " + occurrenceKey))
                .as("still exactly one model Turn after scanner release").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-lost-claim-retire", 202);
        assertNoModelFailure();
    }

    private void assertOpaqueTaskCursorExpired(JsonNode body, String context) {
        JsonNode error = body.path("error");
        assertThat(error.path("code").asText()).as(context).isEqualTo("cursor_expired");
        assertThat(error.has("replay_floor_sequence"))
                .as("%s: opaque task cursor error omits replay_floor_sequence", context).isFalse();
        assertThat(error.has("snapshot_through_sequence"))
                .as("%s: opaque task cursor error omits snapshot_through_sequence", context).isFalse();
    }

    private void submitCompletedPublicTurn(String session, String text, String key, int expectedCompletedTurns)
            throws Exception {
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type",
                "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text", text))),
                key, 202);
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).hasSize(expectedCompletedTurns).allMatch("COMPLETED"::equals));
    }

    private static HarnessConnector availableHarnessStub() {
        return (HarnessConnector) Proxy.newProxyInstance(HarnessConnector.class.getClassLoader(),
                new Class<?>[]{HarnessConnector.class}, (proxy, method, args) -> {
                    if ("isAvailable".equals(method.getName())) {
                        return true;
                    }
                    if ("close".equals(method.getName())) {
                        return null;
                    }
                    throw new AssertionError("Unexpected HarnessConnector call: " + method.getName());
                });
    }

    private record GapObservation(List<JsonNode> prefix, long expectedSequence, long jumpedSequence) { }

    private GapObservation readSessionUntilGap(URI baseUri, String session, long after) throws Exception {
        HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
        try {
            HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(baseUri.toString()
                    + "/v1/agents/sessions/" + session + "/events?stream=true")).GET()
                    .header("X-Qwen-Tenant-Id", tenant).header("Accept", "text/event-stream");
            if (after > 0) {
                req.header("Last-Event-ID", Long.toString(after));
            }
            HttpResponse<InputStream> response = client.send(req.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("SSE through frame-drop relay").isEqualTo(200);
            List<JsonNode> prefix = new ArrayList<>();
            long expected = after + 1;
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null; line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.isEmpty() ? "" : "\n").append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && !data.isEmpty()) {
                        JsonNode frame = json.readTree(data.toString());
                        long seq = frame.path("sequence").asLong();
                        assertThat(id).as("SSE id preserves sequence").isEqualTo(Long.toString(seq));
                        assertThat(event).isEqualTo(frame.path("type").asText());
                        if (seq != expected) {
                            return new GapObservation(prefix, expected, seq);
                        }
                        prefix.add(frame);
                        expected = seq + 1;
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            }
            throw new AssertionError("Expected a delivery gap on " + session + " after sequence " + (expected - 1));
        } finally {
            client.shutdownNow();
        }
    }

    private JsonNode readResyncFrame(String session, long after) throws Exception {
        HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
        try {
            HttpRequest.Builder req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                    + "/v1/agents/sessions/" + session + "/events?stream=true")).GET()
                    .header("X-Qwen-Tenant-Id", tenant).header("Accept", "text/event-stream");
            if (after > 0) {
                req.header("Last-Event-ID", Long.toString(after));
            }
            HttpResponse<InputStream> response = client.send(req.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("resync SSE stream").isEqualTo(200);
            List<JsonNode> resyncFrames = new ArrayList<>();
            List<JsonNode> otherFrames = new ArrayList<>();
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null; line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.isEmpty() ? "" : "\n").append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && !data.isEmpty()) {
                        JsonNode frame = json.readTree(data.toString());
                        if ("agent.session.resync_required".equals(event)) {
                            assertThat(id).as("resync frame carries no SSE id").isNull();
                            assertThat(frame.has("sequence"))
                                    .as("resync frame carries no reconnect sequence").isFalse();
                            assertThat(frame.path("type").asText()).isEqualTo("agent.session.resync_required");
                            assertThat(frame.path("action").asText()).isEqualTo("reload_snapshot");
                            resyncFrames.add(frame);
                        } else {
                            otherFrames.add(frame);
                        }
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            }
            assertThat(otherFrames).as("no partial replay before resync").isEmpty();
            assertThat(resyncFrames).as("exactly one resync frame").hasSize(1);
            return resyncFrames.getFirst();
        } finally {
            client.shutdownNow();
        }
    }

    // Minimal frame-level SSE relay for FG11e delivery-gap testing: forwards every SSE frame
    // untouched except one configured sequence id, which it drops once while leaving subsequent
    // frames' sequence numbers intact.
    private final class SseFrameDropRelay implements AutoCloseable {
        private final long dropSequence;
        private final AtomicBoolean dropped = new AtomicBoolean();
        private final AtomicInteger droppedFrames = new AtomicInteger();
        private final HttpServer server;
        private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();

        SseFrameDropRelay(long dropSequence) throws IOException {
            this.dropSequence = dropSequence;
            this.server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            this.server.setExecutor(executor);
            this.server.createContext("/", this::forward);
            this.server.start();
        }

        URI uri() {
            return URI.create("http://127.0.0.1:" + server.getAddress().getPort());
        }

        int droppedCount() {
            return droppedFrames.get();
        }

        private void forward(HttpExchange exchange) {
            HttpClient upstream = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
            try {
                String pathAndQuery = exchange.getRequestURI().getRawPath()
                        + (exchange.getRequestURI().getRawQuery() == null ? ""
                        : "?" + exchange.getRequestURI().getRawQuery());
                HttpRequest.Builder req = HttpRequest.newBuilder(
                        URI.create("http://127.0.0.1:" + port + pathAndQuery)).GET();
                for (var header : exchange.getRequestHeaders().entrySet()) {
                    String name = header.getKey();
                    if ("X-Qwen-Tenant-Id".equalsIgnoreCase(name)
                            || "Accept".equalsIgnoreCase(name)
                            || "Last-Event-ID".equalsIgnoreCase(name)) {
                        for (String value : header.getValue()) {
                            req.header(name, value);
                        }
                    }
                }
                HttpResponse<InputStream> response = upstream.send(req.build(),
                        HttpResponse.BodyHandlers.ofInputStream());
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(response.statusCode(), 0);
                try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(response.body(), StandardCharsets.UTF_8));
                        OutputStream out = exchange.getResponseBody()) {
                    StringBuilder block = new StringBuilder();
                    String blockId = null;
                    for (String line = reader.readLine(); line != null; line = reader.readLine()) {
                        block.append(line).append('\n');
                        if (line.startsWith("id:")) {
                            blockId = line.substring(3).trim();
                        }
                        if (line.isEmpty()) {
                            if (Long.toString(dropSequence).equals(blockId)
                                    && dropped.compareAndSet(false, true)) {
                                droppedFrames.incrementAndGet();
                            } else {
                                out.write(block.toString().getBytes(StandardCharsets.UTF_8));
                                out.flush();
                            }
                            block.setLength(0);
                            blockId = null;
                        }
                    }
                }
            } catch (IOException | InterruptedException ignored) {
                if (ignored instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                }
            } finally {
                upstream.shutdownNow();
                exchange.close();
            }
        }

        @Override
        public void close() {
            server.stop(0);
            executor.close();
        }
    }

    // A manual run of the definition, once its run has settled completed.
    private String completedRun(String scheduleId, String key) throws Exception {
        String run = request("POST", "/v1/agent-automations/" + scheduleId + "/runs", null, key, 202).path("id")
                .asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(run)));
        return run;
    }

    private static List<String> runIds(JsonNode page) {
        var ids = new ArrayList<String>();
        page.path("data").forEach(run -> ids.add(run.path("id").asText()));
        return ids;
    }

    // The public task of the Session's only automation run.
    private String automationTask(String session) throws Exception {
        JsonNode tasks = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200);
        assertThat(tasks.path("data")).as("one task").hasSize(1);
        JsonNode task = tasks.path("data").path(0);
        assertThat(task.path("kind").asText()).as("the task is the run's").isEqualTo("automation_run");
        return task.path("id").asText();
    }

    // Pages the task's events one at a time from {@code after} into
    // {@code into}, and answers the cursor the last page handed back. A page
    // that hands back the cursor it was read from would page forever.
    private String taskEvents(String session, String task, String after, List<JsonNode> into) throws Exception {
        String cursor = after;
        while (true) {
            JsonNode page = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task + "/events?limit=1"
                    + (cursor == null ? "" : "&after=" + cursor), null, null, 200);
            page.path("data").forEach(into::add);
            String next = page.path("next_cursor").asText();
            if (!page.path("has_more").asBoolean()) {
                return next;
            }
            assertThat(next).as("each page advances the task cursor").isNotEqualTo(cursor);
            cursor = next;
        }
    }

    // The task's committed events, each as its sequence and then exactly what
    // the public read serves for it.
    private List<String> taskLedger(String session, String task) {
        return jdbc.query("SELECT sequence_id, event_type, gmt_create, state, runtime_state FROM ma_public_event"
                + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'TASK' AND stream_id = ?"
                + " ORDER BY sequence_id", (row, index) -> row.getLong("sequence_id") + " "
                        + row.getString("event_type") + " " + row.getLong("gmt_create") + " "
                        + row.getString("state") + " " + row.getString("runtime_state"), tenant, session, task);
    }

    // The served event as its ledger row. The sequence is decoded from the
    // served cursor here rather than re-encoded with the store's own encoder,
    // so the cursor's format is witnessed independently of the code under
    // test. A cursor outside that format fails here: falling back to its
    // decoded text would accept one that decodes to a bare sequence.
    private String servedTaskEvent(JsonNode event) {
        String cursor = new String(Base64.getUrlDecoder().decode(event.path("cursor").asText()),
                StandardCharsets.US_ASCII);
        var position = TASK_CURSOR.matcher(cursor);
        assertThat(position.matches()).as("the served cursor %s names a task position", cursor).isTrue();
        return position.group(1) + " " + event.path("type").asText() + " "
                + event.path("created_at").asLong() + " " + text(event, "state") + " "
                + text(event, "runtime_state");
    }

    private static String text(JsonNode node, String field) {
        return node.hasNonNull(field) ? node.get(field).asText() : null;
    }

    // The Session stream's committed public events, as its frames name them.
    private List<String> sessionLedger(String session) {
        return jdbc.queryForList("SELECT CONCAT(sequence_id, ' ', CAST(event_id AS CHAR), ' ', event_type) FROM"
                + " ma_public_event WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND"
                + " stream_id = '' ORDER BY sequence_id", String.class, tenant, session);
    }

    // The ledger once every Runtime warm a Turn started has reported: the
    // result lands asynchronously and can follow the Turn's completion.
    private List<String> settledSessionLedger(String session) {
        AtomicReference<List<String>> settled = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> {
            List<String> rows = sessionLedger(session);
            settled.set(rows);
            return rows.stream().filter(row -> row.endsWith(" environment.provisioning")).count()
                    == rows.stream().filter(row -> row.endsWith(" environment.ready")
                            || row.endsWith(" environment.failed")).count();
        });
        return settled.get();
    }

    // One client of a Session's public event stream. It owns its HttpClient,
    // so abort cuts the connection mid-stream the way a lost client does;
    // frames is everything it read.
    private final class SessionStream {
        private final List<JsonNode> frames = new CopyOnWriteArrayList<>();
        private final AtomicReference<Throwable> failure = new AtomicReference<>();
        private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
        private final Thread reader;
        private volatile boolean aborted;

        SessionStream(String session, long after) throws Exception {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                    + "/v1/agents/sessions/" + session + "/events?stream=true")).GET()
                    .header("X-Qwen-Tenant-Id", tenant).header("Accept", "text/event-stream");
            if (after > 0) {
                request.header("Last-Event-ID", Long.toString(after));
            }
            HttpResponse<InputStream> response = client.send(request.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("the Session stream of %s", session).isEqualTo(200);
            reader = Thread.ofVirtual().start(() -> read(response.body()));
            streams.add(this);
        }

        // Each frame's SSE id and event name must be its own sequence and
        // type: a resync frame, which carries no id, fails the reader here.
        private void read(InputStream body) {
            try (BufferedReader lines = new BufferedReader(new InputStreamReader(body, StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null; line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.isEmpty() ? "" : "\n").append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && !data.isEmpty()) {
                        JsonNode frame = json.readTree(data.toString());
                        if (!frame.path("sequence").asText().equals(id)
                                || !frame.path("type").asText().equals(event)) {
                            throw new IllegalStateException("SSE id/event " + id + "/" + event + " do not name "
                                    + frame);
                        }
                        frames.add(frame);
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            } catch (IOException | RuntimeException error) {
                if (!aborted) {
                    failure.compareAndSet(null, error);
                }
            }
        }

        long lastSequence() {
            return frames.isEmpty() ? 0 : frames.getLast().path("sequence").asLong();
        }

        void awaitThrough(long sequence) {
            waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
                assertThat(failure.get()).as("the Session stream reader").isNull();
                assertThat(lastSequence()).as("the Session stream reached %s", sequence)
                        .isGreaterThanOrEqualTo(sequence);
            });
        }

        void abort() throws InterruptedException {
            aborted = true;
            client.shutdownNow();
            reader.join(10_000);
            assertThat(reader.isAlive()).as("the cut stream stopped").isFalse();
        }
    }

    // FG11f: the wake turn's Shell output is captured and published, and the
    // arm faults the physical object write. The store never rewrites the
    // object and never re-runs the Shell, so these assertions read what it
    // kept rather than assuming a retry the store does not drive.
    // One method per arm keeps a stall in one arm inside its own ceiling. The
    // selector keeps the meaning it has for fg11b and fg11c: unset runs every
    // arm, and naming one runs only that one.
    @Test
    @Timeout(600)
    void fg11fPublicationFailsBeforeWriteOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "fail-before-write"));
        runPublicationArm("fail-before-write");
    }

    @Test
    @Timeout(600)
    void fg11fPublicationTimesOutOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "timeout"));
        runPublicationArm("timeout");
    }

    @Test
    @Timeout(600)
    void fg11fPublicationFaultsSettleOnceOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "drop-ack-after-write"));
        runPublicationArm("drop-ack-after-write");
    }

    private void runPublicationArm(String arm) throws Exception {
        publicationFaults = publicationFaults(arm);
        boot("fg11f");
        String definition = request("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Run the Shell command the prompt names.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                // A Shell definition must start with an asking policy (#13271);
                // the case answers the wake turn's permission request below.
                "permission_policy", Map.of("approval_mode", "default")), "fg11f-definition", 202)
                .path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", definition, "idempotencyKey", "fg11f-session", "input", List.of(),
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "fg11f-session", 202).path("sessionId").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "FG11_WARM fg11f"))), "fg11f-warm", 202);
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .containsExactly("COMPLETED"));
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11F_SHELL", "* * * * *"), "fg11f-base", 202).path("id").asText();
        // The wake turn asks for permission before it runs the Shell; answer it
        // the way an operator would for as long as this case needs.
        java.util.Set<String> answeredActions = ConcurrentHashMap.newKeySet();
        Thread approver = Thread.ofVirtual().start(() -> {
            for (int attempt = 0; attempt < 240 && !Thread.currentThread().isInterrupted(); attempt++) {
                try {
                    JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                            Map.of("sessionId", session), "fg11f-actions-" + attempt, 200);
                    for (JsonNode action : page.path("data")) {
                        String actionId = action.path("actionId").asText();
                        if (!answeredActions.add(actionId)) {
                            continue;
                        }
                        request("POST", "/api/agent/web-shell/v1/actions/respond", Map.of(
                                "sessionId", session,
                                "actionId", actionId,
                                "idempotencyKey", "fg11f-respond-" + actionId,
                                "requestId", "fg11f-shell",
                                "response", Map.of("kind", "permission", "optionId", "allow",
                                        "inputRevision", action.path("inputRevision").asLong(),
                                        "policyRevision", action.path("policyRevision").asText())),
                                "fg11f-respond-" + actionId, 202);
                    }
                    Thread.sleep(500);
                } catch (InterruptedException stopped) {
                    return;
                } catch (Exception transientFailure) {
                    // The action may not exist yet; keep polling.
                }
            }
        });
        Map<String, Object> occurrence = awaitOccurrence(id, "fired");
        String runId = (String) occurrence.get("run_id");
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(runId))
                .isIn("completed", "failed", "cancelled"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", Integer.class, tenant, session))
                .as("one automation_run").isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                + " WHERE harness_session_id = ?", Integer.class, session)).as("one Shell execution").isEqualTo(1);
        List<String> puts = jdbc.queryForList("SELECT state FROM ma_operation"
                + " WHERE tenant_id = ? AND operation_kind = 'OBJECT_PUT'", String.class, tenant);
        // The injected fault must have fired. Without this a dropped injection
        // leaves an ordinary publication that passes every other assertion.
        assertThat(publicationFaultsSeen.get()).as("the injected fault fired").isGreaterThanOrEqualTo(1);
        if ("drop-ack-after-write".equals(arm)) {
            // The lost ack is transient: the store reconciles by reading the
            // object back and settles the put exactly once.
            assertThat(puts).as("the lost ack reconciles to settled puts").isNotEmpty()
                    .allMatch("RETURNED"::equals);
            assertThat(physicalPuts).as("each object was written exactly once").isNotEmpty()
                    .allSatisfy((key, count) -> assertThat(count).as(key).isEqualTo(1));
            assertThat(publicationObjects).as("the committed object is kept").isNotEmpty();
            // The Shell writes 2 MiB of "a" against a 4 MiB publication limit,
            // so the retained chunks must add up to exactly that and hold the
            // run's own bytes rather than any same-sized placeholder.
            // The store also writes its envelope beside the payload, so count
            // only the chunks that carry this run's own bytes: a same-sized
            // placeholder would leave nothing to count.
            java.util.List<byte[]> captured = publicationObjects.values().stream()
                    .filter(bytes -> bytes.length >= 64 * 1024)
                    .filter(bytes -> {
                        for (byte value : bytes) {
                            if (value != 'a') {
                                return false;
                            }
                        }
                        return true;
                    }).toList();
            assertThat(captured).as("the capture landed as chunks of this run's output").isNotEmpty();
            assertThat(captured.stream().mapToLong(bytes -> bytes.length).sum())
                    .as("the retained payload is the Shell's 2 MiB").isEqualTo(2 * 1024 * 1024);
        } else {
            assertThat(puts).as("a refused write stays unresolved").isNotEmpty()
                    .allMatch("UNKNOWN"::equals);
            assertThat(publicationObjects).as("nothing was stored").isEmpty();
        }
        approver.interrupt();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11f-retire", 202);
    }

    // FG11g: a definition's gate probe decides each fire in the Workspace
    // Runtime before any run is claimed
    // (docs/design/2026-10-22-managed-automation-gate.md): a quiet probe never
    // wakes the Session, a printing one wakes it once with the output attached,
    // a failing one is counted on the definition, and a reply lost after the
    // probe ran replays the Broker's receipt instead of running it again. The
    // probe scripts log every execution to a file beside them, so the number of
    // executions is read from the Workspace, not inferred.
    @Test
    @Timeout(600)
    void fg11gGateProbesDecideEveryFireOnMySql() throws Exception {
        shellSessions = true;
        boot("fg11g");
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        List<Clocked> cases = new ArrayList<>();
        if (selected("fg11g", "quiet-never-wakes")) {
            cases.add(gateQuietNeverWakes());
        }
        if (selected("fg11g", "output-wakes-once")) {
            cases.add(gateOutputWakesOnce());
        }
        if (selected("fg11g", "lost-reply-after-delivery")) {
            cases.add(gateLostReplyAfterDelivery());
        }
        if (selected("fg11g", "failing-gate")) {
            cases.add(gateFailing());
        }
        if (selected("fg11g", "lost-reply-before-claim")) {
            cases.add(gateLostReplyBeforeClaim());
        }
        scannerHold.countDown();
        for (Clocked clocked : cases) {
            clocked.settle();
        }
        assertThat(armed).as("every armed reply was dropped").isEmpty();
        assertNoModelFailure();
    }

    // quiet-never-wakes: two slots of a gate that prints nothing leave two
    // skipped/gate_quiet rows, one probe execution each, no run record and no
    // model prompt; the definition reports the quiet streak.
    private Clocked gateQuietNeverWakes() throws Exception {
        String session = createShellSession("gate-quiet");
        String gate = gateScript("fg11g-quiet", "exit 0");
        JsonNode created = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_QUIET", gate), "fg11g-quiet-base", 202);
        assertThat(created.path("gate").asText()).isEqualTo(gate);
        assertThat(created.has("gate_status")).isFalse();
        String id = created.path("id").asText();
        return () -> {
            List<Map<String, Object>> quiet = awaitDecidedSlots(id, 2);
            try {
                assertThat(quiet).as("every decided quiet slot is withheld").allSatisfy(row -> assertThat(row)
                        .containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet"));
            } catch (AssertionError failure) {
                var replies = operations.stream()
                        .filter(operation -> id.equals(operation.scheduleId()) && "fire_run".equals(operation.kind()))
                        .limit(8).map(operation -> operation.occurrenceKey() + " HTTP " + operation.status()
                                + (operation.dropped() ? " dropped" : "")).toList();
                failure.addSuppressed(new AssertionError("Harness fire replies: " + replies));
                try (var lines = Files.lines(temporary.resolve("harness.log"))) {
                    var errors = lines
                            .filter(line -> line.contains("automation operation fire_run") && line.contains(session))
                            .limit(8).toList();
                    failure.addSuppressed(new AssertionError("Harness fire errors: " + errors));
                } catch (IOException | UncheckedIOException diagnosticFailure) {
                    failure.addSuppressed(diagnosticFailure);
                }
                throw failure;
            }
            assertThat(executions("fg11g-quiet")).as("one probe per quiet slot").isEqualTo(quiet.size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .as("no run while the gate is quiet").isEmpty();
            assertThat(modelPrompts).noneMatch(prompt -> prompt.contains("Automation ID: " + id));
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-quiet-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isEqualTo("quiet");
            assertThat(read.path("gate_status").path("quiet_since_delivery").asInt())
                    .isGreaterThanOrEqualTo(2);
            assertThat(read.path("gate_status").path("consecutive_failures").asInt()).isEqualTo(0);
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-quiet-retire", 202);
        };
    }

    // output-wakes-once: the probe prints on its second execution only; the
    // first slot is quiet, the second fires one run whose model prompt carries
    // the output as data, and nothing fires twice for that occurrence.
    private Clocked gateOutputWakesOnce() throws Exception {
        String session = createShellSession("gate-output");
        String gate = gateScript("fg11g-output",
                "if [ \"$(wc -l < fg11g-output.log)\" -eq 2 ]; then echo \"FG11G_EVENT: comment on #7\"; fi");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_OUTPUT", gate), "fg11g-output-base", 202).path("id").asText();
        return () -> {
            Map<String, Object> fired = awaitOccurrenceWith(id, "fired");
            String key = (String) fired.get("occurrence_key");
            assertOneRun(session, id, (String) fired.get("run_id"), key, 1, 0);
            String prompt = modelPrompts.stream().filter(each -> each.contains("Occurrence: " + key))
                    .findFirst().orElseThrow();
            assertThat(prompt).contains("Gate output.").contains("<gate-output>")
                    .contains("FG11G_EVENT: comment on #7").contains("</gate-output>");
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows.get(0)).as("the first slot was quiet")
                    .containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet");
            assertThat(rows).filteredOn(row -> "fired".equals(row.get("outcome"))).hasSize(1);
            assertThat(executions("fg11g-output")).as("one probe per slot").isEqualTo(rows.size());
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-output-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isIn("delivered", "quiet");
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-output-retire", 202);
        };
    }

    // lost-reply-after-delivery: the probe prints on its first execution and
    // the Harness's fire_run reply is dropped after the run committed. The
    // re-driven call replays the committed run: one probe execution for that
    // slot, one claim, one dispatch, one model prompt.
    private Clocked gateLostReplyAfterDelivery() throws Exception {
        String session = createShellSession("gate-lost-after");
        String gate = gateScript("fg11g-lost-after",
                "if [ \"$(wc -l < fg11g-lost-after.log)\" -eq 1 ]; then echo \"FG11G_LOST_AFTER\"; fi");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_LOST_AFTER", gate), "fg11g-lost-after-base", 202)
                .path("id").asText();
        arm("gate-lost-reply-after-delivery", body -> kind(body, "fire_run")
                && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> fired = awaitOccurrenceWith(id, "fired");
            String key = (String) fired.get("occurrence_key");
            assertThat(((Number) fired.get("attempts")).intValue()).as("re-driven once").isEqualTo(1);
            assertOneRun(session, id, (String) fired.get("run_id"), key, 2, 1);
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows.get(0)).as("the first slot is the delivered one")
                    .containsEntry("occurrence_key", key).containsEntry("outcome", "fired");
            // The dropped reply cost no second execution: one probe per slot.
            assertThat(executions("fg11g-lost-after")).isEqualTo(rows.size());
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-lost-after-retire", 202);
        };
    }

    // failing-gate: a probe that exits 1 withholds every slot as gate_failed,
    // carries its exit and its stderr tail in last_error, grows the
    // definition's failure streak, and never commits a run.
    private Clocked gateFailing() throws Exception {
        String session = createShellSession("gate-failing");
        String gate = gateScript("fg11g-failing", "echo nope >&2; exit 1");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_FAILING", gate), "fg11g-failing-base", 202).path("id").asText();
        return () -> {
            List<Map<String, Object>> rows = awaitDecidedSlots(id, 2);
            assertThat(rows).allSatisfy(row -> assertThat(row)
                    .containsEntry("outcome", "skipped").containsEntry("reason", "gate_failed")
                    .containsEntry("last_error", "exited with code 1; stderr: nope"));
            assertThat(executions("fg11g-failing")).isEqualTo(rows.size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .as("no run while the gate fails").isEmpty();
            assertThat(modelPrompts).noneMatch(prompt -> prompt.contains("Automation ID: " + id));
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-failing-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isEqualTo("failed");
            assertThat(read.path("gate_status").path("consecutive_failures").asInt())
                    .isGreaterThanOrEqualTo(2);
            assertThat(read.path("gate_status").path("last_error").asText())
                    .isEqualTo("exited with code 1; stderr: nope");
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-failing-retire", 202);
        };
    }

    // lost-reply-before-claim: a quiet probe's fire_run reply is dropped. The
    // re-driven call reads the Broker's receipt of the first execution, so the
    // slot still settles quiet after exactly one execution.
    private Clocked gateLostReplyBeforeClaim() throws Exception {
        String session = createShellSession("gate-lost-before");
        String gate = gateScript("fg11g-lost-before", "exit 0");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_LOST_BEFORE", gate), "fg11g-lost-before-base", 202)
                .path("id").asText();
        arm("gate-lost-reply-before-claim", body -> kind(body, "fire_run")
                && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> first = awaitDecidedSlots(id, 1).get(0);
            assertThat(first).containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet");
            assertThat(((Number) first.get("attempts")).intValue()).as("re-driven once").isEqualTo(1);
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && "fire_run".equals(operation.kind())
                    && first.get("occurrence_key").equals(operation.occurrenceKey()))
                    .as("the slot was asked twice, once dropped").hasSize(2)
                    .filteredOn(Operation::dropped).hasSize(1);
            // The replay read the receipt: the script ran once for that slot.
            assertThat(executions("fg11g-lost-before")).isEqualTo(decidedSlots(id).size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .isEmpty();
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-lost-before-retire", 202);
        };
    }

    /** A public Shell Session on the Workspace, warmed by one Turn, the way the publication arm boots. */
    private String createShellSession(String name) throws Exception {
        String definition = request("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Reply with FG11_DONE.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")), "fg11g-definition-" + name, 202)
                .path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", definition, "idempotencyKey", "fg11g-session-" + name, "input", List.of(),
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "fg11g-session-" + name, 202).path("sessionId").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "FG11_WARM " + name))), "fg11g-warm-" + name,
                202);
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .containsExactly("COMPLETED"));
        return session;
    }

    /** A probe script in the Session's directory that logs each execution, then runs `body`. */
    private String gateScript(String name, String body) throws IOException {
        Path child = temporary.resolve("workspace-0").resolve("child");
        Files.writeString(child.resolve(name + ".sh"), "#!/bin/sh\necho run >> " + name + ".log\n" + body + "\n");
        return "sh ./" + name + ".sh";
    }

    private int executions(String name) throws IOException {
        Path log = temporary.resolve("workspace-0").resolve("child").resolve(name + ".log");
        return Files.exists(log) ? Files.readAllLines(log).size() : 0;
    }

    private Map<String, Object> gatedDefinition(String session, String marker, String gate) {
        Map<String, Object> body = new java.util.LinkedHashMap<>(definition(session, marker, "* * * * *"));
        body.put("gate", gate);
        return body;
    }

    // An overlapping slot was refused before the probe ran. Keep all other outcomes for the case assertions.
    private List<Map<String, Object>> decidedSlots(String scheduleId) {
        return jdbc.queryForList("SELECT occurrence_key, outcome, reason, attempts, last_error, run_id"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?"
                + " AND occurrence_key LIKE 'schedule:%' AND outcome <> 'firing'"
                + " AND NOT (outcome = 'skipped' AND reason <=> 'overlap') ORDER BY slot", tenant, scheduleId);
    }

    private List<Map<String, Object>> awaitDecidedSlots(String scheduleId, int count) {
        return waiting().atMost(Duration.ofSeconds(300))
                .until(() -> decidedSlots(scheduleId), rows -> rows.size() >= count);
    }

    /** The first scheduled occurrence that settled with `outcome`, waiting past quiet ones. */
    private Map<String, Object> awaitOccurrenceWith(String scheduleId, String outcome) {
        AtomicReference<Map<String, Object>> found = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(240)).until(() -> {
            for (Map<String, Object> row : decidedSlots(scheduleId)) {
                if (outcome.equals(row.get("outcome"))) {
                    found.set(row);
                    return true;
                }
            }
            return false;
        });
        return found.get();
    }

    private HostedGateTestSupport.PublicationFaults publicationFaults(String arm) {
        return new HostedGateTestSupport.PublicationFaults() {
            @Override
            public void beforePut(String key, byte[] bytes) {
                if ("fail-before-write".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    throw new com.aliyun.oss.OSSException("Injected write failure", "InternalError",
                            "request", "host", "fg11f-bucket", key, "resource");
                }
                if ("timeout".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    try {
                        Thread.sleep(11_000);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    throw new com.aliyun.oss.ClientException("SocketTimeout");
                }
            }

            @Override
            public void afterPut(String key, byte[] bytes) {
                if ("drop-ack-after-write".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    throw new com.aliyun.oss.ClientException("Connection reset after commit");
                }
            }
        };
    }

    // FG11d slice 2: a public TASK_CANCEL stops only the run it names; the
    // definition and its future slots survive.
    @Test
    @Timeout(600)
    void fg11dCancelStopsOnlyTheTargetRunOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("cancel");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-cancel-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-cancel-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-cancel-run")));
        // The public task id is the projection's, not the run record id. The
        // listing is newest-first; pin the kind so a later task cannot silently
        // take the cancel.
        JsonNode tasks = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200);
        JsonNode task = tasks.path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        String taskId = task.path("id").asText();
        assertThat(taskId).as("the run projects a public task").isNotEmpty();
        String cancel = "/v1/agents/sessions/" + session + "/tasks/" + taskId + "/cancel";
        JsonNode first = request("POST", cancel, null, "fg11d-cancel-task", 202);
        assertThat(first.path("id").asText()).as("the first cancel commits an operation").isNotEmpty();
        assertThat(first.path("replayed").asBoolean()).as("the first cancel is not a replay").isFalse();
        // The parked model is the hold point: the turn cannot run, so the cancel
        // wins and the run settles cancelled before the model is released.
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(run))
                .as("the target run is cancelled").isEqualTo("cancelled"));
        assertThat(request("GET", "/v1/agents/sessions/" + session + "/tasks/" + taskId, null, null, 200)
                .path("state").asText()).as("the task settles cancelled").isEqualTo("cancelled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", Integer.class, tenant, id,
                "manual:fg11d-cancel-run")).as("the occurrence settles once").isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", String.class, tenant, id,
                "manual:fg11d-cancel-run")).as("the occurrence fired once").isEqualTo("fired");
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the schedule survives its run's cancel").isEqualTo("live");

        // A second operation could leave the run cancelled too. Check the replay's identity.
        JsonNode second = request("POST", cancel, null, "fg11d-cancel-task", 202);
        assertThat(second.path("id").asText()).as("the retry answers the same operation")
                .isEqualTo(first.path("id").asText());
        assertThat(second.path("task_id").asText()).as("the operation names the cancelled task")
                .isEqualTo(taskId);
        assertThat(second.path("replayed").asBoolean()).as("the retry is answered as a replay").isTrue();
        assertThat(runState(run)).as("the retry changes nothing").isEqualTo("cancelled");
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-cancel-run"))
                .as("the occurrence settles once").containsEntry("outcome", "fired");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-cancel-retire", 202);
    }

    // FG11d: the fire is parked in the relay before the Harness admits it, so the
    // occurrence exists and no run does, and the definition is retired there. The
    // retire settles the occurrence instead of leaving it to the recovery sweep:
    // `skipped` for `definition_retired` with no attempt, no run, no Turn.
    @Test
    @Timeout(600)
    void fg11dRetireAtIntentSettlesTheClaimOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("retire-intent");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_INTENT", "0 0 1 1 *"), "fg11d-intent-base", 202).path("id").asText();
        Hold parked = hold("retire-at-intent",
                body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        // The manual fire blocks while parked, so it cannot run on this thread.
        // Its answer crosses threads as data: an assertion raised inside the
        // thread would be swallowed, and the case would then accept any status.
        AtomicReference<HttpResponse<String>> answered = new AtomicReference<>();
        AtomicReference<Throwable> lost = new AtomicReference<>();
        Thread manual = Thread.ofVirtual().start(() -> {
            try {
                answered.set(send("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-intent-run"));
            } catch (Throwable failure) {
                lost.set(failure);
            }
        });
        assertThat(parked.reached().await(150, TimeUnit.SECONDS)).as("the fire parked at admission").isTrue();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-intent-retire", 202);
        parked.release().countDown();
        manual.join(150_000);
        assertThat(lost.get()).as("the fire request completes").isNull();
        HttpResponse<String> answer = answered.get();
        assertThat(answer).as("the fire was answered").isNotNull();
        // Retire and the fire race: the retire either refuses the fire outright or
        // wins after admission. Any other answer is a defect, so nothing here may
        // absorb it.
        assertThat(answer.statusCode()).as("the fire is admitted or refused: %s", answer.body())
                .isIn(202, 409);
        if (answer.statusCode() == 409) {
            assertThat(answer.body()).as("the refused fire names the skipped run")
                    .contains("automation_run_skipped");
        }
        Map<String, Object> claim = jdbc.queryForMap("SELECT outcome, reason, attempts FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, id,
                "manual:fg11d-intent-run");
        assertThat(claim).as("the retired claim settles skipped, never unknown")
                .containsEntry("outcome", "skipped").containsEntry("reason", "definition_retired");
        assertThat(((Number) claim.get("attempts")).intValue()).as("no attempt was spent").isZero();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("no run commits behind a claim that never started").isEmpty();
        assertThat(modelPrompts).as("the retired claim never reaches the model")
                .noneMatch(prompt -> prompt.contains("FG11D_INTENT"));
    }

    // FG11d (issue #15750): a claim already committed at `intent` (revision 1)
    // whose Harness dies while revision 2 (dispatch) is parked before the store
    // is retired on the replacement Harness before the scanner re-drives it. On
    // the scanner's redrive of the retired schedule's firing occurrence,
    // `HostedAutomationSession.fire()` cancels the held intent directly at
    // revision 2 (`cancelled` / `not_started_proven`) without admitting an input
    // or starting a model Turn.
    @Test
    @Timeout(600)
    void fg11dRetireCommittedIntentCancelsNeverStartedOnMySql() throws Exception {
        // A restarted Harness takes the Session over once its dead writer's lease lapses.
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        storeRelayed = true;
        boot("fg11d");
        String session = createSession("retire-committed-intent");
        String id = create(session, "FG11D_COMMITTED_INTENT", "0 0 1 1 *", "fg11d-committed-intent-base");
        // Hold the scanner until the Harness has restarted and the definition has
        // retired, so the scanner does not re-drive and dispatch the held intent first.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(60));
        String key = "fg11d-committed-intent-run";
        String occurrenceKey = "manual:" + key;
        String runId = AutomationLedgerStore.automationRunId(id, occurrenceKey);
        Hold hold = storeHold("retire-committed-intent",
                body -> (runId + ":2").equals(body.path("commandId").asText()));
        var answer = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                return send("POST", "/v1/agent-automations/" + id + "/runs", null, key);
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }, modelExecutor);
        assertThat(hold.reached().await(90, TimeUnit.SECONDS))
                .as("revision 2 reached the store relay").isTrue();
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("only the intent claim committed before the crash").containsExactly(runId + ":1");
        assertThat(recordRevision(session, "automation_run", runId))
                .as("the run sits at revision 1 (intent)").isEqualTo(1);
        JsonNode intent = automationRunRecord(session, runId);
        assertThat(intent.path("run").path("state").asText())
                .as("the claim state before retirement").isEqualTo("admitted");
        assertThat(intent.path("run").path("execution").asText())
                .as("the claim execution proof before retirement").isEqualTo("intent");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .as("no wake input was dispatched before retirement").isEmpty();
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("no model Turn ran before retirement").isEmpty();

        long generation = coldRestart(session);
        hold.release().countDown();
        assertUnknown(answer.get(90, TimeUnit.SECONDS));
        Map<String, Object> firing = jdbc.queryForMap("SELECT outcome, attempts FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, id, occurrenceKey);
        assertThat(firing).as("the occurrence stays firing awaiting redrive").containsEntry("outcome", "firing");
        assertThat(((Number) firing.get("attempts")).intValue()).as("one deferred attempt recorded").isEqualTo(1);

        // Retry retire under the same idempotency key until the dead writer's lease lapses
        // and the replacement Harness reloads the Session and commits the retirement.
        waiting().atMost(Duration.ofSeconds(90)).pollDelay(Duration.ZERO).pollInterval(Duration.ofSeconds(1))
                .until(() -> {
                    HttpResponse<String> response = send("DELETE", "/v1/agent-automations/" + id, null,
                            "fg11d-committed-intent-retire");
                    if (response.statusCode() == 503) {
                        assertThat(json.readTree(response.body()).path("error").path("code").asText())
                                .as(response.body()).isEqualTo("automation_operation_unknown");
                    } else {
                        assertThat(response.statusCode()).as(response.body()).isEqualTo(202);
                    }
                    return response;
                }, response -> response.statusCode() == 202);
        assertThat(writerGeneration(session)).as("the replacement Harness took over the Session")
                .isGreaterThan(generation);
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the definition retired before the redrive").isEqualTo("retired");
        assertThat(commands(session, "retireSchedule")).as("one retire revision committed").hasSize(1);
        assertThat(recordRevision(session, "automation_run", runId))
                .as("retirement did not dispatch the held intent").isEqualTo(1);

        scannerHold.countDown();
        waiting().atMost(Duration.ofSeconds(60)).until(() ->
                List.of("completed", "failed", "cancelled").contains(runState(runId))
                        && !"firing".equals(jdbc.queryForObject(
                                "SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                                        + " AND schedule_id = ? AND occurrence_key = ?",
                                String.class, tenant, id, occurrenceKey)));
        assertThat(runState(runId)).as("the held intent settles cancelled").isEqualTo("cancelled");
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", String.class, tenant, id, occurrenceKey))
                .as("the occurrence leaves firing once the Harness settles the retired intent")
                .isEqualTo("fired");
        assertThat(recordRevision(session, "automation_run", runId))
                .as("the retired intent settled directly at revision 2").isEqualTo(2);
        JsonNode settled = automationRunRecord(session, runId);
        assertThat(settled.path("run").path("state").asText())
                .as("the settled run state").isEqualTo("cancelled");
        assertThat(settled.path("run").path("execution").asText())
                .as("the settled execution proves the run never started").isEqualTo("not_started_proven");
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("claim then cancel-at-intent revision").containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("no separate settleRun revision is needed").isEmpty();
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .as("no wake input was ever admitted").isEmpty();
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .as("no wake turn ever ran or settled").isEmpty();
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("the retired intent never reached the model").isEmpty();
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(session, "automation_run", runId));
        assertThat(request("GET", "/v1/agents/sessions/" + session + "/tasks/" + taskId, null, null, 200)
                .path("state").asText()).as("the projected public task is cancelled").isEqualTo("cancelled");
        assertNoModelFailure();
    }

    // FG11d: a Session carrying a live definition is closed, and the next slot
    // records `skipped` for `session_not_active` with no model Turn. This pins
    // today's behaviour rather than changing it; later slots reach the same
    // admission refusal while the definition stays live, which the reason line
    // tells apart from a retirement.
    @Test
    @Timeout(600)
    void fg11dClosedSessionSkipsTheNextSlotOnMySql() throws Exception {
        workspaceLifecycle = true;
        boot("fg11d");
        String session = createSession("close-queued");
        // Park the scanner until the Session has closed: a minute boundary in
        // the setup window would otherwise let the definition fire while the
        // Session is still active, and that prompt would outlive the close and
        // redden the final assertion for the wrong reason.
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_CLOSE", "* * * * *"), "fg11d-close-base", 202).path("id").asText();
        String close = request("POST", "/v1/agents/sessions/" + session + "/close", null, "fg11d-close", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(request("GET",
                "/v1/agents/sessions/" + session + "/operations/" + close, null, null, 200)
                .path("status").asText()).as("the close completes").isEqualTo("completed"));
        // The close is what decides the slot's fate, so the scanner starts here.
        scannerHold.countDown();
        assertThat(awaitOccurrence(id, "skipped")).as("the skip names the closed Session")
                .containsEntry("reason", "session_not_active");
        assertThat(modelPrompts).as("no Turn starts for a closed Session")
                .noneMatch(prompt -> prompt.contains("FG11D_CLOSE"));
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-close-retire", 202);
    }

    // FG11d: a close cannot cut a turn that is in flight. The Session answers
    // `409 turn_active`, so an automation input queued behind that turn is
    // decided by the turn rather than by the close attempt — the refusal is what
    // this arm can pin, because no close ever reaches the queue.
    @Test
    @Timeout(600)
    void fg11dCloseIsRefusedWhileATurnIsActiveOnMySql() throws Exception {
        workspaceLifecycle = true;
        boot("fg11d");
        String session = createSession("close-turn-active");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-active-base", 202).path("id").asText();
        // The fire parks on the model, so the Session carries an active turn.
        request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-active-held", 202);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-active-held")));
        HttpResponse<String> refused = send("POST", "/v1/agents/sessions/" + session + "/close", null,
                "fg11d-close-active");
        assertThat(refused.statusCode()).as("a close cannot cut an active turn").isEqualTo(409);
        assertThat(refused.body()).as("the refusal names the turn").contains("turn_active");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_kind = 'CLOSE'", Integer.class, tenant, session))
                .as("the refusal leaves no close operation to deliver").isZero();
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-active-retire", 202);
    }

    // FG11d: a retry under the same key reuses the run it already created. The
    // second POST answers that run, records no second occurrence and starts no
    // second Turn, so a client retrying a lost answer cannot double the work.
    @Test
    @Timeout(600)
    void fg11dRetriedFireReusesItsRunOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("retry-reuse");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_RETRY", "0 0 1 1 *"), "fg11d-retry-base", 202).path("id").asText();
        String first = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-retry-run", 202)
                .path("id").asText();
        String second = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-retry-run", 202)
                .path("id").asText();
        assertThat(second).as("the retry answers the run it already made").isEqualTo(first);
        // The fire commits asynchronously: wait for the occurrence and for the
        // Turn it starts before judging what the retry did not add.
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?",
                String.class, tenant, id)).as("one occurrence").hasSize(1));
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("Automation ID: " + id)));
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("both requests share one Turn").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-retry-retire", 202);
    }

    // FG11d: a run that completes on its own keeps its outcome. A cancel that
    // arrives after the run settled is refused with
    // `409 task_action_unavailable`, and neither the run nor its occurrence is
    // rewritten.
    @Test
    @Timeout(600)
    void fg11dSettledRunKeepsItsOutcomeOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("settled-outcome");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_SETTLED", "0 0 1 1 *"), "fg11d-settled-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-settled-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(runState(run))
                .as("the run completes on its own").isEqualTo("completed"));
        JsonNode task = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200)
                .path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        HttpResponse<String> refused = send("POST",
                "/v1/agents/sessions/" + session + "/tasks/" + task.path("id").asText() + "/cancel", null,
                "fg11d-settled-cancel");
        assertThat(refused.statusCode()).as("a settled run is not cancellable: %s", refused.body()).isEqualTo(409);
        // The refusal is the projection's "does not accept a cancellation now",
        // not `task_already_settled`: the settled task is no longer a cancel
        // target at all, so the coordinator never reaches its terminal branch.
        assertThat(refused.body()).as("the refusal names the closed window")
                .contains("task_action_unavailable");
        assertThat(runState(run)).as("the run keeps its own outcome").isEqualTo("completed");
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-settled-run"))
                .as("the occurrence stays fired").containsEntry("outcome", "fired");
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-settled-retire", 202);
    }

    // FG11d: a second manual fire cannot join a Session that is already running
    // this definition's turn. Admission refuses it with `overlap` — the open
    // Turn and the definition's overlap policy each answer so, and the cell
    // pins the answer rather than which arm produced it — so the queue the
    // cancellation matrix would cancel never forms: the refusal is recorded
    // where an occurrence would go, no run commits behind it and no Turn starts.
    @Test
    @Timeout(600)
    void fg11dSecondFireIsRefusedWhileTheFirstRunsOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("second-fire");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-second-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-second-first", 202)
                .path("id").asText();
        // The parked model keeps the first run non-terminal, so countActive still
        // sees it. The refusal below is answered by the definition's default
        // `skip` policy at one active run (AutomationScanner's count arm), not by
        // the open-Turn arm: that arm reads public `ma_turn` rows, and none is
        // open here — createSession's warm turn has already completed. Every
        // admission arm answers the same reason, so this cell cannot tell them
        // apart, and it does not pin the open-Turn guard.
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-second-first")));
        HttpResponse<String> refused = send("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-second-refused");
        assertThat(refused.statusCode()).as("a second fire is refused while the Turn runs: %s",
                refused.body()).isEqualTo(409);
        assertThat(refused.body()).as("the refusal names the overlap")
                .contains("automation_run_skipped").contains("overlap");
        Map<String, Object> decision = jdbc.queryForMap("SELECT outcome, reason, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-second-refused");
        assertThat(decision).as("the refused fire records why it did not run")
                .containsEntry("outcome", "skipped").containsEntry("reason", "overlap");
        assertThat(((Number) decision.get("attempts")).intValue()).as("no attempt was spent").isZero();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("only the admitted run exists").containsExactly(run);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("the refused fire starts no Turn").hasSize(1);
        assertThat(runState(run)).as("the first run is untouched by the refusal").isEqualTo("running");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-second-retire", 202);
    }

    // FG11d: a cancel stops the run it names and leaves the Session usable. Once
    // the target settles `cancelled`, the next manual fire is admitted and runs
    // to completion — the cancelled turn does not leave the Session wedged, and
    // the definition stays `live`. A scheduled future slot is outside this arm:
    // the definition's cron never comes due inside it.
    @Test
    @Timeout(600)
    void fg11dSiblingRunSurvivesACancelOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("cancel-isolation");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-iso-base", 202).path("id").asText();
        String first = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-iso-first", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-iso-first")));
        JsonNode task = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200)
                .path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        request("POST", "/v1/agents/sessions/" + session + "/tasks/" + task.path("id").asText() + "/cancel", null,
                "fg11d-iso-cancel", 202);
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(first))
                .as("the target run is cancelled").isEqualTo("cancelled"));
        // The cancelled turn's model call is still in flight; releasing it must
        // not revive the run, and the Session has to admit what comes next.
        heldModel.countDown();
        String sibling = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-iso-sibling", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(sibling))
                .as("the sibling run completes").isEqualTo("completed"));
        assertThat(runState(first)).as("the cancel still stands").isEqualTo("cancelled");
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the schedule survives both").isEqualTo("live");
        // Every sibling cancel cell pins the occurrence ledger. The row count only
        // catches a spurious third key: a re-drive of a named key is an UPDATE on
        // the (tenant, schedule, occurrence_key) primary key — `deferOccurrence`
        // bumps `attempts` — so it leaves the count alone and is caught by the
        // attempts assertion instead.
        Map<String, Object> cancelled = jdbc.queryForMap("SELECT outcome, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-iso-first");
        assertThat(cancelled).as("the cancelled key keeps its one fired occurrence")
                .containsEntry("outcome", "fired");
        assertThat(((Number) cancelled.get("attempts")).intValue())
                .as("the cancelled key is never re-driven").isZero();
        Map<String, Object> siblingOccurrence = jdbc.queryForMap("SELECT outcome, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-iso-sibling");
        assertThat(siblingOccurrence).as("the sibling key fires its own occurrence")
                .containsEntry("outcome", "fired");
        assertThat(((Number) siblingOccurrence.get("attempts")).intValue())
                .as("the sibling key is never re-driven").isZero();
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ?", String.class, tenant, id))
                .as("no third occurrence key exists").hasSize(2);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-iso-first"))
                .as("the cancelled run keeps its one Turn").hasSize(1);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-iso-sibling"))
                .as("the sibling runs its own Turn").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-iso-retire", 202);
    }

    // FG11d (issue #15750): under `queue_one` admission admits a second manual
    // fire while the first run is active — the open-Turn arm reads only public
    // `ma_turn` rows and the automation wake turn is journal-side, so it never
    // fires — and the second run commits with its input queued behind the
    // parked turn. A public TASK_CANCEL on that queued run commits
    // `cancel.requested` without touching the active run; once the active turn
    // finishes, the wake pump settles the queued input model-free so the queued
    // run ends `cancelled` / `not_started_proven` with zero model calls while
    // the active run completes and the schedule stays `live`.
    @Test
    @Timeout(600)
    void fg11dQueueOneAdmitsASecondFireOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("queue-one");
        Map<String, Object> body = new java.util.LinkedHashMap<>(
                definition(session, "FG11A_HOLD", "0 0 1 1 *"));
        body.put("overlap", "queue_one");
        String id = request("POST", "/v1/agent-automations", body, "fg11d-queue-base", 202)
                .path("id").asText();
        String active = request("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-queue-active", 202).path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-queue-active")));
        // queue_one admits at one active run, so this fire commits its own run whose
        // input waits behind the parked turn: no second prompt may appear.
        String queued = request("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-queue-second", 202).path("id").asText();
        assertThat(queued).as("the queued fire commits its own run").isNotEqualTo(active);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> runState(queued) != null);
        assertThat(runState(queued)).as("the queued run is committed, not settled")
                .isNotIn("cancelled", "completed", "failed");
        // The parked turn, not the overlap arm, is what holds the queued input, so this
        // is an observation over a dwell rather than an attribution to `queue_one`.
        waiting().atMost(Duration.ofSeconds(2)).during(Duration.ofMillis(1500))
                .until(() -> modelPrompts.stream().noneMatch(
                        prompt -> prompt.contains("manual:fg11d-queue-second")));
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-queue-second"))
                .as("the queued occurrence is recorded as fired").containsEntry("outcome", "fired");
        assertThat(runState(active)).as("the active run is untouched")
                .isNotIn("cancelled", "completed", "failed");

        String queuedTaskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(session, "automation_run", queued));
        JsonNode tasks = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200);
        assertThat(tasks.path("data")).extracting(task -> task.path("id").asText())
                .as("the queued run is projected as a public task").contains(queuedTaskId);
        JsonNode cancel = request("POST", "/v1/agents/sessions/" + session + "/tasks/" + queuedTaskId + "/cancel",
                null, "fg11d-queue-cancel", 202);
        assertThat(cancel.path("id").asText()).as("the cancel commits an operation").isNotEmpty();
        assertThat(cancel.path("task_id").asText()).as("the operation targets the queued task")
                .isEqualTo(queuedTaskId);
        assertThat(cancel.path("replayed").asBoolean()).as("the first cancel is not a replay").isFalse();
        // Wait for the cancel intent to land in the journal while the active turn is still
        // parked on the model, confirming it does not abort the active run.
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(events(session, "cancel.requested"))
                .as("cancel.requested committed for the queued run").contains("automation-cancel:" + queued));
        assertThat(runState(active)).as("cancelling the queued run leaves the active run running")
                .isNotIn("cancelled", "completed", "failed");

        heldModel.countDown();
        waiting().atMost(Duration.ofSeconds(120)).until(() ->
                List.of("completed", "failed", "cancelled").contains(runState(active))
                        && List.of("completed", "failed", "cancelled").contains(runState(queued)));
        assertThat(runState(active)).as("the active run completes normally").isEqualTo("completed");
        assertThat(runState(queued)).as("the queued run settles cancelled").isEqualTo("cancelled");
        JsonNode settledQueued = automationRunRecord(session, queued);
        assertThat(settledQueued.path("run").path("state").asText())
                .as("the queued run record state").isEqualTo("cancelled");
        assertThat(settledQueued.path("run").path("execution").asText())
                .as("the queued run proves it never started a model turn").isEqualTo("not_started_proven");
        assertThat(request("GET", "/v1/agents/sessions/" + session + "/tasks/" + queuedTaskId, null, null, 200)
                .path("state").asText()).as("the queued public task settles cancelled").isEqualTo("cancelled");
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(queued + ":"))
                .as("the queued run claimed and dispatched once").containsExactly(queued + ":1", queued + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(queued + ":"))
                .as("the queued run settled once").containsExactly(queued + ":3");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(active + ":"))
                .as("the active run settled once").containsExactly(active + ":3");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(queued))
                .as("the queued input was consumed by a model-free settle").containsExactly("turn:" + queued + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-queue-second"))
                .as("the cancelled queued run never reached the model").isEmpty();
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-queue-active"))
                .as("the active run kept its one model Turn").hasSize(1);
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the schedule stays live after cancelling the queued run").isEqualTo("live");
        Map<String, Object> queuedOccurrence = jdbc.queryForMap("SELECT outcome, attempts FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, id,
                "manual:fg11d-queue-second");
        assertThat(queuedOccurrence).as("the queued occurrence settled once").containsEntry("outcome", "fired");
        assertThat(((Number) queuedOccurrence.get("attempts")).intValue())
                .as("the queued occurrence was never re-driven").isZero();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-queue-retire", 202);
        assertNoModelFailure();
    }

    private void boot(String letter) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG11 requires real MySQL").startsWith("jdbc:mysql:");
        this.letter = letter;
        tenant = letter.replace("fg11", "fg11-") + "-" + UUID.randomUUID().toString().substring(0, 8);
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Files.createDirectory(temporary.resolve("broker"));
        if (publicationFaults != null || workspaceLifecycle || shellSessions) {
            // Durable local-process mode refuses a Runtime state directory any
            // other account can read: the publication arms need it for a public
            // Shell Session, and the Workspace lifecycle arm needs it before a
            // close can be admitted.
            Files.setPosixFilePermissions(temporary.resolve("broker"),
                    java.nio.file.attribute.PosixFilePermissions.fromString("rwx------"));
        }
        Path root = Files.createDirectory(temporary.resolve("workspace-0"));
        Files.createDirectory(root.resolve("child"));
        // Keep the initialized root's mtime distinct from its birth time without sleeping.
        Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        port = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        harnessRelay = new HostedLifecycleRelay();
        harnessRelay.backend(URI.create("http://127.0.0.1:" + port));
        harnessRelay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public byte[] rewriteRequest(HostedLifecycleRelay.Request request) throws Exception {
                if ("POST".equals(request.method())
                        && request.path().startsWith("/internal/managed-harness-work/v1/requests/")
                        && request.path().endsWith(":reply")) {
                    String prefix = "/internal/managed-harness-work/v1/requests/";
                    String id = request.path().substring(prefix.length(), request.path().length() - ":reply".length());
                    HostedLifecycleRelay.Request original = polledRequests.remove(id);
                    if (original != null) {
                        int replyStatus = json.readTree(request.body()).path("status").asInt();
                        return relayed(original, replyStatus) ? request.body() : null;
                    }
                }
                if ("POST".equals(request.method())
                        && "/internal/managed-harness-work/v1/poll".equals(request.path())
                        && (activeHolds.get() > 0 || !releasedWorkItems.isEmpty())
                        && request.body().length > 0) {
                    ObjectNode poll = (ObjectNode) json.readTree(request.body());
                    poll.put("waitMillis", Math.min(poll.path("waitMillis").asInt(100), 100));
                    return json.writeValueAsBytes(poll);
                }
                return request.body();
            }

            @Override
            public byte[] rewriteResponse(HostedLifecycleRelay.Request request, int status, byte[] responseBody)
                    throws Exception {
                if ("POST".equals(request.method())
                        && "/internal/managed-harness-work/v1/poll".equals(request.path()) && status == 200
                        && responseBody.length > 0) {
                    ObjectNode pollReply = (ObjectNode) json.readTree(responseBody);
                    ArrayNode kept = json.createArrayNode();
                    boolean modified = false;
                    for (JsonNode item : pollReply.path("requests")) {
                        String path = item.path("path").asText();
                        if (path.endsWith(OPERATIONS)) {
                            byte[] decoded = item.path("body").isTextual()
                                    ? Base64.getDecoder().decode(item.path("body").asText())
                                    : new byte[0];
                            var logical = new HostedLifecycleRelay.Request(
                                    item.path("method").asText(), path, Map.of(), decoded);
                            polledRequests.put(item.path("requestId").asText(), logical);
                            Hold matched = takeHold(logical);
                            if (matched != null) {
                                modified = true;
                                activeHolds.incrementAndGet();
                                matched.reached().countDown();
                                Thread.ofVirtual().start(() -> {
                                    try {
                                        if (matched.release().await(90, TimeUnit.SECONDS)) {
                                            releasedWorkItems.add(item);
                                        }
                                    } catch (InterruptedException interrupted) {
                                        Thread.currentThread().interrupt();
                                    } finally {
                                        activeHolds.decrementAndGet();
                                    }
                                });
                                continue;
                            }
                        }
                        kept.add(item);
                    }
                    for (JsonNode released = releasedWorkItems.poll(); released != null;
                            released = releasedWorkItems.poll()) {
                        kept.add(released);
                        modified = true;
                    }
                    if (modified) {
                        pollReply.set("requests", kept);
                        return json.writeValueAsBytes(pollReply);
                    }
                }
                return responseBody;
            }
        });
        if (storeRelayed) {
            storeRelay = new HostedLifecycleRelay();
            storeRelay.backend(URI.create("http://127.0.0.1:" + port));
            storeRelay.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    return storeHeld(request);
                }

                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    return storeAnswered(request, status);
                }
            });
        }
        startSpring(cli, root);
        harnessCli = cli;
        startHarness();
        register(root);
        publicRelay = new HostedLifecycleRelay();
        publicRelay.backend(URI.create("http://127.0.0.1:" + port));
        publicRelay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) {
                // The relay copies the exchange's headers, whose names it normalizes.
                List<String> key = request.headers().entrySet().stream()
                        .filter(header -> header.getKey().equalsIgnoreCase("Idempotency-Key"))
                        .flatMap(header -> header.getValue().stream()).toList();
                String wanted = publicDrop.get();
                // compareAndSet compares identity, so it is handed the armed instance itself.
                return status != 202 || wanted == null || !key.contains(wanted)
                        || !publicDrop.compareAndSet(wanted, null);
            }
        });
    }

    // Records each journal commit the Harness sends the store, by command id, and closes the
    // connection without the store's answer for the armed one: the store committed it, and the
    // Harness never reads that it did.
    private boolean storeAnswered(HostedLifecycleRelay.Request request, int status) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().contains("/transactions:commit")) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        String command = body.path("commandId").asText();
        if (status / 100 == 2) {
            for (var hold : storeAfterHolds.entrySet()) {
                if (hold.getValue().rule().test(body) && storeAfterHolds.remove(hold.getKey()) != null) {
                    storeCommits.add(command + " held-after-commit");
                    hold.getValue().reached().countDown();
                    assertThat(hold.getValue().release().await(90, TimeUnit.SECONDS)).as(hold.getKey()).isTrue();
                    return false;
                }
            }
        }
        String wanted = storeDrop.get();
        boolean drop = status / 100 == 2 && command.equals(wanted) && storeDrop.compareAndSet(wanted, null);
        storeCommits.add(command + (drop ? " dropped" : " " + status));
        return !drop;
    }

    // Parks or drops the armed journal commit before the store sees it.
    private boolean storeHeld(HostedLifecycleRelay.Request request) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().contains("/transactions:commit")) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        String command = body.path("commandId").asText();
        if (command.equals(storeDropBeforeCommit.get())) {
            storeCommits.add(command + " dropped-before-commit");
            return false;
        }
        for (var hold : storeHolds.entrySet()) {
            if (hold.getValue().rule().test(body) && storeHolds.remove(hold.getKey()) != null) {
                hold.getValue().reached().countDown();
                assertThat(hold.getValue().release().await(90, TimeUnit.SECONDS)).as(hold.getKey()).isTrue();
                return false;
            }
        }
        return true;
    }

    // Matches and claims the first hold rule for an automation operation so the relay can
    // park that work item off the poll loop until its case releases it.
    private Hold takeHold(HostedLifecycleRelay.Request request) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().endsWith(OPERATIONS)) {
            return null;
        }
        JsonNode body = json.readTree(request.body());
        for (var hold : holds.entrySet()) {
            if (hold.getValue().rule().test(body) && holds.remove(hold.getKey()) != null) {
                return hold.getValue();
            }
        }
        return null;
    }

    // Records each automation operation and drops the reply of the first one an armed rule
    // matches: the Harness answered, the connection closes, Spring never reads the 202.
    private boolean relayed(HostedLifecycleRelay.Request request, int status) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().endsWith(OPERATIONS)) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        boolean drop = false;
        if (status == 202) {
            for (var rule : armed.entrySet()) {
                if (rule.getValue().test(body) && armed.remove(rule.getKey()) != null) {
                    drop = true;
                    break;
                }
            }
        }
        operations.add(new Operation(body.path("kind").asText(), body.path("scheduleId").asText(),
                body.path("occurrenceKey").asText(), body.toString(), status, drop));
        return !drop;
    }

    private void startSpring(Path cli, Path root) {
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user", "root"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url="
                        + (storeRelay == null ? "http://127.0.0.1:" + port : storeRelay.uri()),
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.request-timeout=10s",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.automation.enabled=true",
                "--qwen.managed-agent.automation.scan-delay=1s",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process="
                        + (publicationFaults != null || workspaceLifecycle || shellSessions),
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                        + (publicationFaults != null || workspaceLifecycle || shellSessions
                                || "Linux".equals(System.getProperty("os.name"))),
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=fg11-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + root));
        arguments.addAll(springExtras);
        if (publicationFaults != null) {
            arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port, "fg11f-bucket", 4L * 1024 * 1024));
            arguments.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
            arguments.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
            // Workspace Shell refuses the server default of yolo; the session
            // still runs yolo from its definition, so the wake turn needs no
            // approval round-trip.
            arguments.add("--qwen.managed-agent.harness.approval-mode=default");
        } else if (shellSessions) {
            arguments.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
            arguments.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
            arguments.add("--qwen.managed-agent.harness.approval-mode=default");
        }
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    context.getBeanFactory().registerSingleton("fg11Authentication", authentication());
                    if (publicationFaults != null) {
                        HostedGateTestSupport.stubPublicationOss(context, publicationObjects, "fg11f-oss",
                                publicationFaults, physicalPuts);
                    }
                })
                .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
    }

    private void register(Path root) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?, 'FG11', ?, ?,"
                        + " 'ACTIVE')", tenant, "workspace-0", "storage-0", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", tenant, "workspace-0", "actor".getBytes(StandardCharsets.UTF_8));
        // Registration must follow the same condition as the guard itself: the
        // guard allows Linux and macOS, and a public Shell wake turn verifies
        // the registered root before any execution.
        if (publicationFaults != null || workspaceLifecycle || shellSessions
                || "Linux".equals(System.getProperty("os.name"))) {
            spring.getBean(com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class)
                    .register(tenant, "storage-0", UUID.randomUUID().toString());
        }
    }

    private String createSession(String name) throws Exception {
        var body = Map.of("agent_id", "qwen-code", "input", List.of(), "workspace",
                Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        String session = request("POST", "/v1/agents/sessions", body, "session-" + name, 202).path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        // #14548: no warm-up Turn. The automation verbs must create a
        // never-attached Session on the Harness the way its first Turn
        // would; every case below pins that by defining on this Session.
        return session;
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        return new AuthenticatedTenantActor() {
                            public String tenantId() { return tenant; }
                            public String actorId() { return "actor"; }
                            public String getName() { return "actor"; }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents", "/v1/agents/*", "/v1/agent-automations",
                "/v1/agent-automations/*", "/api/agent/web-shell/*");
        return filter;
    }

    // A cold Harness: fresh HOME and QWEN_HOME in pull-only mode.
    private void startHarness() throws Exception {
        Path cli = harnessCli;
        Path home = Files.createDirectory(temporary.resolve("home-" + UUID.randomUUID()));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        Path healthFile = home.resolve("hosted-harness-health.json");
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", "fg11-fixture"),
                "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "fg11-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path log = temporary.resolve("harness.log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(log.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(), "OPENAI_API_KEY",
                "fake-local-key", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST, "TMPDIR", temporary.toString()));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1");
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", harnessRelay.uri().toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, log);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    // Answers every wake Turn at once with text, except a prompt carrying FG11A_HOLD, which
    // waits for the case to release it.
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String prompt = "";
            boolean hasToolMessage = false;
            for (JsonNode message : body.path("messages")) {
                if ("user".equals(message.path("role").asText())) {
                    prompt = message.path("content").toString();
                } else if ("tool".equals(message.path("role").asText())) {
                    hasToolMessage = true;
                }
            }
            modelPrompts.add(prompt);
            // FG11c's turn-crash holds only its manual run's wake turn: later slots of the
            // same definition must keep running while the crashed one is reconciled.
            if (prompt.contains("FG11A_HOLD")
                    || (prompt.contains("FG11C_HOLD") && prompt.contains("Occurrence: manual:"))) {
                // Outlive the whole method: a crash case releases this in teardown, and a
                // timeout here would surface as a broken pipe during the NEXT case.
                heldModel.await(900, TimeUnit.SECONDS);
            }
            if (prompt.contains("FG11C_PARKED_TOOL") && prompt.contains("Occurrence: manual:")
                    && !hasToolMessage) {
                var call = json.createObjectNode().put("id", "fg11").put("object", "chat.completion.chunk")
                        .put("created", 1).put("model", "fg11-fixture");
                var callChoice = call.putArray("choices").addObject().put("index", 0);
                callChoice.putObject("delta").put("role", "assistant").putArray("tool_calls").addObject()
                        .put("index", 0).put("id", "fg11c-parked-tool").put("type", "function")
                        .putObject("function").put("name", "run_shell_command")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "command", "echo $$ >> tool-runs.log && : > tool-started"
                                        + " && while [ ! -f tool-release ]; do sleep 0.2; done",
                                "description", "Park a Runtime Shell execution for FG11c crash recovery")));
                callChoice.putNull("finish_reason");
                String first = "data: " + json.writeValueAsString(call) + "\n\n";
                callChoice.putObject("delta");
                callChoice.put("finish_reason", "tool_calls");
                byte[] toolCall = (first + "data: " + json.writeValueAsString(call)
                        + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, toolCall.length);
                exchange.getResponseBody().write(toolCall);
                return;
            }
            if (prompt.contains("FG11F_SHELL") && shellSteps.getAndIncrement() == 0) {
                var call = json.createObjectNode().put("id", "fg11").put("object", "chat.completion.chunk")
                        .put("created", 1).put("model", "fg11-fixture");
                var callChoice = call.putArray("choices").addObject().put("index", 0);
                callChoice.putObject("delta").put("role", "assistant").putArray("tool_calls").addObject()
                        .put("index", 0).put("id", "fg11f-tool").put("type", "function")
                        .putObject("function").put("name", "run_shell_command")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "command", "head -c 2097152 /dev/zero | tr '\\0' a",
                                "description", "Write the publication proof")));
                callChoice.putNull("finish_reason");
                String first = "data: " + json.writeValueAsString(call) + "\n\n";
                callChoice.putObject("delta");
                callChoice.put("finish_reason", "tool_calls");
                byte[] toolCall = (first + "data: " + json.writeValueAsString(call)
                        + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, toolCall.length);
                exchange.getResponseBody().write(toolCall);
                return;
            }
            var chunk = json.createObjectNode().put("id", "fg11").put("object", "chat.completion.chunk")
                    .put("created", 1).put("model", "fg11-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant").put("content", "FG11_DONE");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private void assertNoModelFailure() {
        assertThat(modelFailure.get()).as("model stub").isNull();
        assertThat(harnessRelay.failure()).as("Harness relay").isNull();
        assertThat(publicRelay.failure()).as("public relay").isNull();
        if (storeRelay != null) {
            assertThat(storeRelay.failure()).as("store relay").isNull();
        }
    }

    private JsonNode request(String method, String path, Object body, String key, int expected) throws Exception {
        HttpResponse<String> response = send(method, path, body, key);
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    private HttpResponse<String> send(String method, String path, Object body, String key) throws Exception {
        return http.send(builder("http://127.0.0.1:" + port + path, method, body, key).build(),
                HttpResponse.BodyHandlers.ofString());
    }

    private HttpRequest.Builder builder(String url, String method, Object body, String key) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(60))
                .header("X-Qwen-Tenant-Id", tenant).header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        return request;
    }

    private long placementEpoch(String session) {
        return jdbc.queryForObject("SELECT harness_placement_epoch FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, tenant, session);
    }

    private long writerGeneration(String session) {
        Long generation = jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, tenant, session);
        return generation == null ? 0 : generation;
    }

    // The relay's operation log and the Harness log, kept for the CI upload either way.
    private void writeEvidence() throws IOException {
        if (temporary == null || harnessRelay == null) {
            return;
        }
        Path cases = Files.createDirectories(Path.of("target", "fg11-cases", letter, tenant));
        var lines = new ArrayList<String>();
        for (Operation operation : operations) {
            lines.add(json.writeValueAsString(Map.of("kind", operation.kind(), "scheduleId",
                    operation.scheduleId(), "occurrenceKey", operation.occurrenceKey(), "status",
                    operation.status(), "dropped", operation.dropped())));
        }
        Files.write(cases.resolve("operations.jsonl"), lines);
        Path log = temporary.resolve("harness.log");
        if (Files.exists(log)) {
            Files.copy(log, cases.resolve("harness.log"), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        if ("fg11f".equals(letter) && jdbc != null) {
            Files.writeString(cases.resolve("publication-state.json"), json.writeValueAsString(Map.of(
                    "resources", jdbc.queryForList("SELECT session_id, resource_id, kind, byte_length, sha256, storage_kind, state, capture_state, OCTET_LENGTH(inline_bytes) AS inline_byte_length"
                            + " FROM ma_resource WHERE tenant_id = ? AND kind = 'managed-tool-outcome' ORDER BY resource_id LIMIT 16", tenant),
                    "publications", jdbc.queryForList("SELECT session_id, publication_id, producer_phase, is_quarantined, admission_resource_id"
                            + " FROM ma_output_capture WHERE tenant_id = ? ORDER BY publication_id LIMIT 16", tenant),
                    "heads", jdbc.queryForList("SELECT session_id, has_activity_diagnostics, journal_revision, committed_sequence, recovery_status, recovery_detail_code"
                            + " FROM ma_session_head WHERE tenant_id = ? AND head_kind = 'MANAGED_SESSION' ORDER BY session_id LIMIT 16", tenant))));
        }
    }

    // Awaitility ignores the interrupt a @Timeout sends, so every wait fails on it.
    private static ConditionFactory waiting() {
        return await().ignoreExceptionsInstanceOf(CannotAcquireLockException.class)
                .failFast("The case's @Timeout interrupted it", () -> Thread.currentThread().isInterrupted())
                .pollInterval(Duration.ofMillis(200));
    }

    @AfterEach
    void stop() throws Exception {
        heldModel.countDown();
        if (scannerHold != null) {
            scannerHold.countDown();
        }
        if (materializerHold != null) {
            materializerHold.countDown();
        }
        if (wakeHold != null) {
            wakeHold.countDown();
        }
        holds.values().forEach(hold -> hold.release().countDown());
        // A crash case that failed before its SIGKILL must not leave the relay waiting on a
        // commit the store will never see.
        storeHolds.values().forEach(hold -> hold.release().countDown());
        storeAfterHolds.values().forEach(hold -> hold.release().countDown());
        Throwable failure = null;
        List<org.junit.jupiter.api.function.Executable> cleanup = List.of(
                this::writeEvidence,
                this::dropRefusals,
                () -> streams.forEach(stream -> stream.client.shutdownNow()),
                () -> {
                    if (harness != null) {
                        harness.descendants().forEach(ProcessHandle::destroyForcibly);
                        harness.destroyForcibly();
                        harness.waitFor(10, TimeUnit.SECONDS);
                    }
                },
                () -> { if (spring != null) {
                    spring.close();
                } },
                () -> { if (harnessRelay != null) {
                    harnessRelay.close();
                } },
                () -> { if (publicRelay != null) {
                    publicRelay.close();
                } },
                () -> { if (storeRelay != null) {
                    storeRelay.close();
                } },
                () -> { if (model != null) {
                    model.stop(0);
                } },
                () -> { if (modelExecutor != null) {
                    modelExecutor.close();
                } });
        for (var step : cleanup) {
            try {
                step.execute();
            } catch (Throwable error) {
                if (failure == null) {
                    failure = error;
                } else {
                    failure.addSuppressed(error);
                }
            }
        }
        if (failure instanceof Exception error) {
            throw error;
        }
        if (failure instanceof Error error) {
            throw error;
        }
    }
}
