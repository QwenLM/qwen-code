package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedSkillCatalogSource;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * A Session of one Workspace that delegates to another, through a real control
 * plane, Broker, Workers and one Hosted Harness. The Harness has one Turn slot,
 * so a wait that kept its slot would never see its target run.
 */
class HostedSessionDelegationIT {
    private static final String TOKEN = "session-delegation-fixture";
    private static final String DIGEST = "sha256:" + "d".repeat(64);
    private static final String TOOL = "create_sub_session";
    private static final String NOTIFICATION = "<task-notification>";
    private static final String TASK_PROMPT = "TARGET_TASK: write the proof";
    private static final String TASK_RESULT = "Proof written in the destination.";
    private static final Pattern PROMPT = Pattern.compile(
            "SOURCE_(FIRST_TURN|SENT|FOLLOW_UP|STOPPED)|TARGET_(TASK|LATER|OWN|AGAIN|MORE)|" + NOTIFICATION);
    /** Prompts of Sessions that a person created. */
    private static final Pattern PERSONAL = Pattern.compile("TARGET_(OWN|MORE)");
    private static final Pattern LAUNCH = Pattern.compile("SOURCE_STOPPED (\\d+)");
    private static final Pattern NAMED_SESSION = Pattern.compile("Session ([0-9a-f-]{36}) in Workspace workspace-1");

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final Map<String, byte[]> publications = new ConcurrentHashMap<>();
    private final List<String> delegationAnswers = new CopyOnWriteArrayList<>();
    private final List<String> notifications = new CopyOnWriteArrayList<>();
    private final AtomicInteger targetTasks = new AtomicInteger();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private String node;
    private List<Path> roots;
    private int port;
    private int keys;
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private HostedLifecycleRelay relay;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private HttpServer model;
    private HttpServer packageLinks;
    private ExecutorService modelExecutor;
    private Process harness;
    private int turnSlots = 1;
    /** Short, because a new Harness waits for the lease of the one that was killed. */
    private String writerLease = "14s";
    /** Gives the Sessions of each Workspace a default Skill of the same name. */
    private boolean workspaceSkills;
    /** The cgroup that Linux needs for the extensions that hold the Skills. */
    private Path extensionRoot;
    /** The model requests with each prompt. */
    private final Map<String, List<String>> asked = new ConcurrentHashMap<>();
    /** What the next follow-up call names besides the destination and the prompt. */
    private volatile Map<String, Object> followUp = Map.of();
    /** The arguments of each {@code SOURCE_STOPPED} call, by the number in its prompt. */
    private final List<Map<String, Object>> launches = new CopyOnWriteArrayList<>();
    /** Holds back the reply of the {@code TARGET_OWN} Turn. */
    private final CountDownLatch ownReply = new CountDownLatch(1);

    @Test
    @Timeout(300)
    void delegatesInBothModesAndStopsOnlyItsOwnTurn() throws Exception {
        workspaceSkills = true;
        boot();
        String source = createSession("workspace-0");

        String waiting = submit(source, "SOURCE_FIRST_TURN");
        JsonNode approval = awaitAction(source, TOOL);
        assertThat(approval.at("/inputPreview/text").asText()).contains("workspace-1", TASK_PROMPT);
        answer(approval);
        JsonNode first = awaitTarget(source, 1);
        String target = first.path("targetSessionId").asText();
        JsonNode write = awaitAction(target, "write_file");
        assertThat(task(source, first).path("state").asText()).isEqualTo("waiting");
        assertThat(turnStatus(source, waiting)).isEqualTo("RUNNING");
        answer(write);
        awaitTurn(source, waiting, "COMPLETED");
        assertThat(delegationAnswers).singleElement().asString().contains(TASK_RESULT);
        assertThat(roots.get(1).resolve("proof.txt")).hasContent("from workspace-1");
        assertThat(roots.get(0).resolve("proof.txt")).doesNotExist();
        assertThat(roots.get(0).resolve("child")).isEmptyDirectory();
        JsonNode completed = task(source, first);
        assertThat(completed.path("kind").asText()).isEqualTo("session_delegation");
        assertThat(completed.path("state").asText()).isEqualTo("completed");
        assertThat(completed.path("targetWorkspaceId").asText()).isEqualTo("workspace-1");
        assertThat(completed.has("childSessionId")).isFalse();
        assertThat(workspaceOf(target)).isEqualTo("workspace-1");
        assertThat(workspaceOf(source)).isEqualTo("workspace-0");

        String sent = submit(source, "SOURCE_SENT");
        answer(awaitAction(source, TOOL));
        awaitTurn(source, sent, "COMPLETED");
        JsonNode second = awaitTarget(source, 2);
        String background = second.path("targetSessionId").asText();
        assertThat(delegationAnswers).hasSize(2).last().asString()
                .contains(background, second.path("taskId").asText()).doesNotContain(TASK_RESULT);
        assertThat(notifications).isEmpty();
        answer(awaitAction(background, "write_file"));
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(notifications).hasSize(1);
            assertThat(delivered(source)).isEqualTo(2);
        });
        assertThat(notifications.getFirst()).contains(TASK_RESULT);

        String cancelled = submit(source, "SOURCE_FIRST_TURN");
        answer(awaitAction(source, TOOL));
        JsonNode third = awaitTarget(source, 3);
        String stopped = third.path("targetSessionId").asText();
        awaitAction(stopped, "write_file");
        String untouched = submit(target, "TARGET_LATER");
        request("POST", "/v1/agents/sessions/" + source + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", cancelled), 202);
        awaitTurn(source, cancelled, "CANCELLED");
        awaitTurn(stopped, third.path("targetTurnId").asText(), "CANCELLED");
        awaitTurn(target, untouched, "COMPLETED");
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            JsonNode ended = task(source, third);
            assertThat(ended.path("state").asText()).isEqualTo("cancelled");
            assertThat(ended.path("stopRequested").asBoolean()).isTrue();
        });
        awaitTurn(stopped, submit(stopped, "TARGET_LATER"), "COMPLETED");

        request("POST", "/v1/agents/sessions/" + source + "/close", null, 202);
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() ->
                assertThat(sessionStatus(source)).isEqualTo("CLOSED"));
        for (String session : List.of(target, background, stopped)) {
            assertThat(sessionStatus(session)).as(session).isEqualTo("ACTIVE");
        }
        assertThat(targetTasks.get()).isEqualTo(3);
        assertThat(notifications).hasSize(1);
        // The Skills of a Session join its menu with its second Turn.
        assertThat(asked.get("SOURCE_SENT")).allSatisfy(request ->
                assertThat(request).contains("RULE_OF_workspace-0", "SKILL_OF_workspace-0"));
        assertThat(asked.get("TARGET_TASK")).allSatisfy(request ->
                assertThat(request).contains("RULE_OF_workspace-1"));
        assertThat(asked.get("TARGET_LATER")).allSatisfy(request ->
                assertThat(request).contains("RULE_OF_workspace-1", "SKILL_OF_workspace-1"));
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(300)
    void continuesExistingSessionsAndWaitsForABusyOne() throws Exception {
        turnSlots = 2;
        boot();
        String source = createSession("workspace-0");
        String turn = submit(source, "SOURCE_FIRST_TURN");
        answer(awaitAction(source, TOOL));
        JsonNode first = awaitTarget(source, 1);
        answer(awaitAction(first.path("targetSessionId").asText(), "write_file"));
        awaitTurn(source, turn, "COMPLETED");

        // The model can only continue a Session that an answer names.
        Matcher named = NAMED_SESSION.matcher(delegationAnswers.getFirst());
        assertThat(named.find()).isTrue();
        String target = named.group(1);
        assertThat(target).isEqualTo(first.path("targetSessionId").asText());
        followUp = Map.of("sessionId", target);
        turn = submit(source, "SOURCE_FOLLOW_UP");
        JsonNode approval = awaitAction(source, TOOL);
        assertThat(approval.at("/inputPreview/text").asText()).contains("workspace-1", target);
        answer(approval);
        awaitTurn(source, turn, "COMPLETED");
        assertThat(delegationAnswers).hasSize(2).last().asString().contains("Earlier: " + TASK_RESULT);

        String own = createSession("workspace-1");
        String running = submit(own, "TARGET_OWN");
        followUp = Map.of("sessionId", own, "completion", "sent");
        turn = submit(source, "SOURCE_FOLLOW_UP");
        answer(awaitAction(source, TOOL));
        awaitTurn(source, turn, "COMPLETED");
        assertThat(delegationAnswers).hasSize(3).last().asString().contains("its start is not confirmed yet");
        assertThat(turnsOf(own)).containsExactly(running);
        ownReply.countDown();
        awaitTurn(own, running, "COMPLETED");
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(notifications).hasSize(1);
        });
        assertThat(notifications.getFirst()).contains("Earlier: My own work.", own);
        assertThat(turnsOf(own)).hasSize(2);
        assertThat(turnsOf(target)).hasSize(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?", Integer.class, tenant))
                .isEqualTo(3);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(300)
    void aLostStartAnswerAndARestartLeaveOneTargetAndOneResult() throws Exception {
        boot();
        var lost = new AtomicInteger();
        relay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) {
                return !request.path().endsWith("/delegations:dispatch") || lost.getAndIncrement() > 0;
            }
        });
        String source = createSession("workspace-0");
        String turn = submit(source, "SOURCE_FIRST_TURN");
        answer(awaitAction(source, TOOL));
        JsonNode task = awaitTarget(source, 1);
        assertThat(lost.get()).isPositive();
        String target = task.path("targetSessionId").asText();
        awaitAction(target, "write_file");

        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        spring.close();
        startSpring();
        startHarness();

        answer(awaitAction(target, "write_file"));
        awaitTurn(target, task.path("targetTurnId").asText(), "COMPLETED");
        awaitTurn(source, turn, "COMPLETED");
        assertThat(delegationAnswers).singleElement().asString().contains(TASK_RESULT);
        assertThat(task(source, task).path("state").asText()).isEqualTo("completed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?", Integer.class, tenant))
                .isEqualTo(2);
        assertThat(roots.get(1).resolve("proof.txt")).hasContent("from workspace-1");
        assertThat(notifications).isEmpty();
        assertThat(modelFailure.get()).isNull();
        assertThat(relay.failure()).isNull();
    }

    @Test
    @Timeout(300)
    void aHarnessKilledBetweenAnyTwoCommitsLeavesOneTargetAndOneResult() throws Exception {
        stopBetweenAnyTwoCommits(stops -> {
            harness.destroyForcibly();
            assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
            stops.release();
            startHarness();
        });
    }

    @Test
    @Timeout(300)
    void aControlPlaneRestartedBetweenAnyTwoCommitsLeavesOneTargetAndOneResult() throws Exception {
        // The Harness lives on, and no lease of its Sessions may lapse during the restart.
        writerLease = "60s";
        stopBetweenAnyTwoCommits(stops -> {
            // A server that only closes would first finish the work it has begun, and record what it gave up.
            var crashed = spring;
            stops.unreachable();
            crashed.getWebServer().stop();
            ((AutoCloseable) jdbc.getDataSource()).close();
            crashed.getBean("managedAgentExecutor", ExecutorService.class).shutdownNow();
            stops.release();
            startSpring();
            stops.reachable();
            crashed.close();
        });
    }

    /** Stops one delegation at each step, all at the same time, so that one crash covers every step. */
    private void stopBetweenAnyTwoCommits(Crash crash) throws Exception {
        turnSlots = 32;
        boot();
        // The relay's own four threads could hold only four delegations at once.
        var threads = spring.getBean("childRelayExecutor", ThreadPoolTaskExecutor.class);
        threads.setMaxPoolSize(32);
        threads.setCorePoolSize(32);
        var stops = new Stops();
        relay.fault(stops);
        Map<String, String> turns = new LinkedHashMap<>();
        Map<String, String> targets = new HashMap<>();
        for (Stop stop : Stop.values()) {
            // A new Session is waited for; an existing one answers with a notification.
            for (boolean existing : List.of(false, true)) {
                String source = createSession("workspace-0");
                stops.at.put(source, stop);
                if (existing) {
                    targets.put(source, createSession("workspace-1"));
                    launches.add(Map.of("workspace", "workspace-1", "prompt", "TARGET_MORE",
                            "sessionId", targets.get(source), "completion", "sent"));
                } else {
                    launches.add(Map.of("workspace", "workspace-1", "prompt", "TARGET_LATER"));
                }
                turns.put(source, submit(source, "SOURCE_STOPPED " + (launches.size() - 1)));
            }
        }
        Map<String, JsonNode> approvals = new HashMap<>();
        for (String source : turns.keySet()) {
            approvals.put(source, awaitAction(source, TOOL));
        }
        // The relay starts a delegation itself that has no target after 15 seconds,
        // so those that stop before they have one go last.
        for (boolean started : List.of(true, false)) {
            Set<String> sources = turns.keySet().stream()
                    .filter(source -> stops.at.get(source).ordinal() > Stop.STARTED.ordinal() == started)
                    .collect(Collectors.toSet());
            for (String source : sources) {
                answer(approvals.get(source));
            }
            await("every stop").atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                assertThat(stops.reached).containsAll(sources);
            });
        }

        crash.run(stops);

        for (var turn : turns.entrySet()) {
            String source = turn.getKey();
            Stop stop = stops.at.get(source);
            awaitTurn(source, turn.getValue(), "COMPLETED");
            await(stop.name()).atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
                assertThat(tasks(source)).singleElement().satisfies(task ->
                        assertThat(task.path("state").asText()).as(task.toString()).isEqualTo("completed"));
                assertThat(received(source)).isEqualTo(1);
                if (targets.containsKey(source)) {
                    assertThat(notifications).anyMatch(text -> text.contains(targets.get(source)));
                }
            });
        }
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                assertThat(jdbc.queryForList("SELECT state FROM ma_operation WHERE tenant_id = ?"
                        + " AND operation_kind = 'CHILD_SESSION_START'", String.class, tenant))
                        .hasSize(turns.size()).containsOnly("done"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?", Integer.class, tenant))
                .isEqualTo(2 * turns.size());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn t JOIN ma_session_head h"
                + " ON h.tenant_id = t.tenant_id AND h.session_id = t.session_id"
                + " WHERE t.tenant_id = ? AND h.workspace_id = 'workspace-1'", Integer.class, tenant))
                .isEqualTo(turns.size());
        assertThat(notifications).as("one notification for each sent result").hasSize(targets.size());
        // A higher revision means a new step, which needs its own stops.
        assertThat(jdbc.queryForObject("SELECT MAX(revision) FROM ma_session_record WHERE tenant_id = ?"
                + " AND domain = 'child_run'", Integer.class, tenant)).isEqualTo(6);
        assertThat(modelFailure.get()).isNull();
        assertThat(relay.failure()).isNull();
    }

    private static final class WorkspaceSkills implements ManagedSkillCatalogSource {
        @Override
        public String id() {
            return "workspace-skills";
        }

        @Override
        public List<Entry> catalog(Context context) {
            String platform = "Linux".equals(System.getProperty("os.name")) ? "linux" : "darwin";
            return List.of(new Entry(new Reference(id(), "skill", context.workspaceId(), "1"),
                    new ManagedExtensionPackages.Target(platform, "any"), "proof", "Prove it", true));
        }

        @Override
        public Resolved resolve(Context context, Reference reference) {
            return new Resolved(reference, reference.resourceId(), null);
        }

        @Override
        public InputStream open(Context context, Resolved source) throws IOException {
            var archive = new ByteArrayOutputStream();
            try (var zip = new ZipOutputStream(archive)) {
                zip.putNextEntry(new ZipEntry("SKILL.md"));
                zip.write(("---\nname: proof\ndescription: SKILL_OF_" + source.archiveId() + "\n---\nProve it.")
                        .getBytes(StandardCharsets.UTF_8));
            }
            return new ByteArrayInputStream(archive.toByteArray());
        }
    }

    private interface Crash {
        void run(Stops stops) throws Exception;
    }

    /** A step of a delegation, by the request that ends or begins it. */
    private enum Stop {
        RECORDED("startChildRun", "", true),
        STARTING("commitChildRunRecord", ":2", true),
        STARTED(null, null, true),
        NAMED("commitChildRunRecord", ":3", true),
        ENDED("commitChildRunRecord", ":4", false),
        COPIED("commitChildRunRecord", ":4", true),
        DELIVERING("acceptChildResult", ":accept", false),
        ACCEPTED("acceptChildResult", ":accept", true),
        CONFIRMED("commitChildRunRecord", ":5", true),
        WOKEN("acceptChildResult", ":consume", false),
        CONSUMED("acceptChildResult", ":consume", true);

        private final String operation;
        private final String command;
        /** Whether the request takes effect, and only its answer is lost. */
        private final boolean answerLost;

        Stop(String operation, String command, boolean answerLost) {
            this.operation = operation;
            this.command = command;
            this.answerLost = answerLost;
        }

        boolean matches(HostedLifecycleRelay.Request request) {
            if (operation == null) {
                return request.path().endsWith("/delegations:dispatch");
            }
            String body = new String(request.body(), StandardCharsets.UTF_8);
            return body.contains("\"operation\":\"" + operation + "\"")
                    && body.matches("(?s).*\"commandId\":\"[^\"]*" + command + "\".*");
        }
    }

    /** Holds the request that each Session stops at until the crash, and then loses it. */
    private static final class Stops implements HostedLifecycleRelay.Fault {
        private final Map<String, Stop> at = new ConcurrentHashMap<>();
        private final Set<String> reached = ConcurrentHashMap.newKeySet();
        private final CountDownLatch crashed = new CountDownLatch(1);
        private volatile CountDownLatch server = new CountDownLatch(0);

        /** New requests wait for the next server, because a longer outage fails a Turn that needs its Store. */
        void unreachable() {
            server = new CountDownLatch(1);
        }

        void reachable() {
            server.countDown();
        }

        void release() {
            crashed.countDown();
        }

        @Override
        public boolean before(HostedLifecycleRelay.Request request) throws Exception {
            if (!passes(request, false)) {
                return false;
            }
            server.await();
            return true;
        }

        @Override
        public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
            return passes(request, true);
        }

        private boolean passes(HostedLifecycleRelay.Request request, boolean done) throws InterruptedException {
            for (var stop : at.entrySet()) {
                if (crashed.getCount() > 0 && stop.getValue().answerLost == done
                        && request.path().contains(stop.getKey()) && stop.getValue().matches(request)) {
                    reached.add(stop.getKey());
                    crashed.await();
                    return false;
                }
            }
            return true;
        }
    }

    private void boot() throws Exception {
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        if (System.getProperty("mysql.url") != null) {
            database = new IsolatedManagedSchemaMySqlTestDatabase();
        }
        Files.createDirectory(temporary.resolve("harness-decoy"));
        for (String directory : List.of("broker", "cache")) {
            Files.createDirectory(temporary.resolve(directory),
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        }
        roots = List.of(Files.createDirectory(temporary.resolve("root-0")),
                Files.createDirectory(temporary.resolve("root-1")));
        for (int index = 0; index < roots.size(); index++) {
            Path root = roots.get(index);
            Files.createDirectory(root.resolve("child"));
            Files.writeString(root.resolve("where.txt"), "workspace-" + index);
            Files.writeString(root.resolve("QWEN.md"), "RULE_OF_workspace-" + index);
            Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        }
        port = HostedGateTestSupport.reservePort();
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::replyAsModel);
        model.start();
        relay = new HostedLifecycleRelay();
        relay.backend(URI.create("http://127.0.0.1:" + port));
        startSpring();
        var guard = spring.getBean(WorkspaceStorageGuard.class);
        for (int index = 0; index < roots.size(); index++) {
            WorkspaceTestStorage.prepareNativeRoot(roots.get(index));
            guard.register(tenant, "storage-" + index, UUID.randomUUID().toString());
            String workspace = "workspace-" + index;
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE')",
                    tenant, workspace, "storage-" + index, workspace, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
        }
        startHarness();
    }

    private void startSpring() throws IOException {
        String url = database != null ? database.url()
                : "jdbc:h2:mem:" + tenant + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + url,
                "--spring.datasource.driver-class-name="
                        + (database != null ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=" + relay.uri(),
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.event-transport.enabled=false",
                "--qwen.managed-agent.session-store.writer-lease-duration=" + writerLease,
                "--qwen.managed-agent.dispatch.lease-duration=15s",
                "--qwen.managed-agent.dispatch.lease-renew-interval=5s",
                "--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.workspace-shell-enabled=true",
                "--qwen.managed-agent.harness.cross-workspace-delegation-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary.resolve("harness-decoy"),
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=delegation-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli));
        arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port, "private-test-bucket", 1048576));
        for (int index = 0; index < roots.size(); index++) {
            String mount = "--qwen.managed-agent.runtime-broker.workspace-mounts[" + index + "].";
            arguments.addAll(List.of(mount + "tenant-id=" + tenant, mount + "storage-id=storage-" + index,
                    mount + "root=" + roots.get(index)));
        }
        if (workspaceSkills) {
            arguments.addAll(List.of("--qwen.managed-agent.extensions.enabled=true",
                    "--qwen.managed-agent.extensions.self-service-enabled=true",
                    "--qwen.managed-agent.extensions.allowed-actors[0]=actor",
                    "--qwen.managed-agent.extensions.artifact-directory=" + temporary.resolve("artifacts"),
                    "--qwen.managed-agent.managed-extensions.enabled=true",
                    "--qwen.managed-agent.managed-extensions.cache-directory=" + temporary.resolve("cache")));
            if ("Linux".equals(System.getProperty("os.name"))) {
                extensionRoot = HostedGateTestSupport.createCgroup("delegation");
                arguments.add("--qwen.managed-agent.managed-extensions.cgroup-root=" + extensionRoot);
            } else {
                arguments.add("--qwen.managed-agent.managed-extensions.mode=developer-process-group");
            }
        }
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    if (workspaceSkills) {
                        context.getBeanFactory().registerSingleton("workspaceSkills", new WorkspaceSkills());
                    }
                    context.getBeanFactory().registerSingleton("delegationAuthentication",
                            HostedGateTestSupport.authentication(tenant, "delegation-fixture"));
                    HostedGateTestSupport.stubPublicationOss(context, publications, "delegation-oss-fixture");
                })
                .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        if (workspaceSkills) {
            packageLinks = HostedGateTestSupport.servePackageLinks(spring);
        }
    }

    private void startHarness() throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Path runtime = Files.createDirectories(temporary.resolve("runtime"));
        Path health = runtime.resolve("hosted-harness-health.json");
        Files.deleteIfExists(health);
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "delegation-model"), "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(Map.of("id", "delegation-model",
                        "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path log = temporary.resolve("harness.log");
        String decoy = temporary.resolve("harness-decoy").toString();
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness",
                "--http-bridge", "--require-auth", "--no-web", "--workspace", decoy,
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port, "--managed-runtime-broker-token", TOKEN)
                .directory(new java.io.File(decoy)).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(log.toFile()));
        Map<String, String> environment = builder.environment();
        String path = environment.get("PATH");
        environment.clear();
        environment.put("PATH", path);
        for (String name : List.of("HOME", "USERPROFILE")) {
            environment.put(name, home.toString());
        }
        for (String name : List.of("TMPDIR", "TMP", "TEMP")) {
            environment.put(name, temporary.toString());
        }
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        environment.putAll(Map.of("QWEN_HOME", config.toString(), "QWEN_RUNTIME_DIR", runtime.toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", health.toString(), "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST, "QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1",
                "QWEN_MANAGED_HARNESS_WORK_URL", relay.uri().toString(), "QWEN_HOSTED_HARNESS_MAX_TURNS", String.valueOf(turnSlots)));
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, health, log);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    /**
     * A model whose reply depends on the Turn's own prompt and on how many tools
     * that Turn has run: a source delegates once, a target reads where it is and
     * writes what it found.
     */
    private void replyAsModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String prompt = "";
            String content = "";
            String said = "";
            List<String> results = new ArrayList<>();
            for (JsonNode message : body.path("messages")) {
                String text = message.path("content").toString();
                Matcher marker = PROMPT.matcher(text);
                if ("user".equals(message.path("role").asText()) && marker.find()) {
                    prompt = marker.group();
                    content = text;
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(text);
                } else if ("assistant".equals(message.path("role").asText())
                        && message.path("content").asText().endsWith(".")) {
                    said = message.path("content").asText();
                }
            }
            asked.computeIfAbsent(prompt, key -> new CopyOnWriteArrayList<>()).add(body.toString());
            boolean source = prompt.startsWith("SOURCE_") || prompt.equals(NOTIFICATION);
            assertThat(body.toString()).doesNotContain(source ? "_OF_workspace-1" : "_OF_workspace-0");
            List<String> tools = new ArrayList<>();
            body.path("tools").forEach(tool -> tools.add(tool.at("/function/name").asText()));
            boolean personal = PERSONAL.matcher(body.path("messages").toString()).find();
            assertThat(tools.contains(TOOL)).as("%s offered to %s", TOOL, prompt).isEqualTo(source || personal);
            if (!source) {
                assertThat(body.path("messages").toString()).doesNotContain("SOURCE_");
            }
            switch (prompt) {
                case "SOURCE_FIRST_TURN", "SOURCE_SENT", "SOURCE_FOLLOW_UP" -> {
                    if (results.isEmpty()) {
                        Map<String, Object> arguments = new HashMap<>(Map.of("workspace", "workspace-1"));
                        if ("SOURCE_FOLLOW_UP".equals(prompt)) {
                            arguments.put("prompt", "TARGET_AGAIN: what did you say?");
                            arguments.putAll(followUp);
                        } else {
                            arguments.putAll(Map.of("prompt", TASK_PROMPT, "name", "Proof"));
                        }
                        if ("SOURCE_SENT".equals(prompt)) {
                            arguments.put("completion", "sent");
                        }
                        call(exchange, TOOL, arguments);
                    } else {
                        delegationAnswers.add(results.getFirst());
                        say(exchange, "Delegation answered.");
                    }
                }
                case "SOURCE_STOPPED" -> {
                    if (results.isEmpty()) {
                        Matcher launch = LAUNCH.matcher(content);
                        assertThat(launch.find()).isTrue();
                        call(exchange, TOOL, launches.get(Integer.parseInt(launch.group(1))));
                    } else {
                        say(exchange, "Delegation answered.");
                    }
                }
                case "TARGET_TASK" -> {
                    if (results.isEmpty()) {
                        targetTasks.incrementAndGet();
                        call(exchange, "read_file", Map.of("file_path", "where.txt"));
                    } else if (results.size() == 1) {
                        assertThat(results.getFirst()).contains("workspace-1");
                        call(exchange, "write_file",
                                Map.of("file_path", "proof.txt", "content", "from workspace-1"));
                    } else {
                        say(exchange, TASK_RESULT);
                    }
                }
                case NOTIFICATION -> {
                    Matcher launch = LAUNCH.matcher(body.path("messages").toString());
                    if (launch.find()) {
                        assertThat(content).as("result of another delegation")
                                .contains((String) launches.get(Integer.parseInt(launch.group(1))).get("sessionId"));
                    }
                    notifications.add(content);
                    say(exchange, "Result received.");
                }
                case "TARGET_LATER", "TARGET_MORE" -> say(exchange, "Still open.");
                case "TARGET_OWN" -> {
                    assertThat(ownReply.await(90, TimeUnit.SECONDS)).isTrue();
                    say(exchange, "My own work.");
                }
                case "TARGET_AGAIN" -> say(exchange, "Earlier: " + said);
                default -> throw new AssertionError("Unexpected model request: " + body.path("messages"));
            }
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private void call(HttpExchange exchange, String name, Map<String, Object> arguments) throws IOException {
        var delta = json.createObjectNode().put("role", "assistant");
        delta.putArray("tool_calls").addObject().put("index", 0).put("id", "call-" + UUID.randomUUID())
                .put("type", "function").putObject("function").put("name", name)
                .put("arguments", json.writeValueAsString(arguments));
        stream(exchange, delta, "tool_calls");
    }

    private void say(HttpExchange exchange, String text) throws IOException {
        stream(exchange, json.createObjectNode().put("role", "assistant").put("content", text), "stop");
    }

    private void stream(HttpExchange exchange, JsonNode delta, String finish) throws IOException {
        var chunk = json.createObjectNode().put("id", "delegation").put("object", "chat.completion.chunk")
                .put("created", 0).put("model", "delegation-model");
        chunk.putArray("choices").addObject().put("index", 0).put("finish_reason", finish).set("delta", delta);
        byte[] response = ("data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    private String createSession(String workspace) throws Exception {
        return request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", workspace, "cwd_relative", "child")), 202).path("id").asText();
    }

    private String submit(String session, String text) throws Exception {
        return request("POST", "/api/agent/web-shell/v1/turns/submit", Map.of("sessionId", session,
                "idempotencyKey", "delegation-" + ++keys,
                "input", List.of(Map.of("type", "input_text", "text", text))), 202).path("turnId").asText();
    }

    private JsonNode awaitAction(String session, String tool) {
        return awaitPresent(() -> {
            JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query", Map.of("sessionId", session), 200);
            for (JsonNode action : page.path("data")) {
                if (tool.equals(action.path("toolName").asText())) {
                    return action;
                }
            }
            return null;
        }, tool + " approval of " + session);
    }

    private void answer(JsonNode action) throws Exception {
        String id = action.path("actionId").asText();
        request("POST", "/api/agent/web-shell/v1/actions/respond", Map.of(
                "sessionId", action.path("sessionId").asText(), "actionId", id, "idempotencyKey", id,
                "response", Map.of("kind", "permission", "optionId", "allow",
                        "inputRevision", action.path("inputRevision").asLong(),
                        "policyRevision", action.path("policyRevision").asText())), 202);
    }

    /** The newest of a Session's delegations, once there are {@code count} and it has a target. */
    private JsonNode awaitTarget(String session, int count) {
        return awaitPresent(() -> {
            JsonNode page = tasks(session);
            if (page.size() != count) {
                return null;
            }
            for (JsonNode task : page) {
                String state = task.path("state").asText();
                if (task.has("targetTurnId") && !"completed".equals(state)) {
                    return task;
                }
            }
            return null;
        }, "target " + count + " of " + session);
    }

    private JsonNode awaitPresent(java.util.concurrent.Callable<JsonNode> read, String what) {
        return await(what).atMost(Duration.ofSeconds(90)).until(() -> {
            assertThat(modelFailure.get()).isNull();
            return read.call();
        }, java.util.Objects::nonNull);
    }

    private JsonNode tasks(String session) throws Exception {
        return request("POST", "/api/agent/web-shell/v1/tasks/query", Map.of("sessionId", session), 200).path("data");
    }

    private JsonNode task(String session, JsonNode known) throws Exception {
        for (JsonNode task : tasks(session)) {
            if (task.path("taskId").equals(known.path("taskId"))) {
                return task;
            }
        }
        throw new AssertionError("Task disappeared: " + known);
    }

    private void awaitTurn(String session, String turn, String status) {
        await(status + " Turn of " + session).atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(turnStatus(session, turn)).isEqualTo(status);
        });
    }

    private String turnStatus(String session, String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    private List<String> turnsOf(String session) {
        return jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY id",
                String.class, tenant, session);
    }

    private String sessionStatus(String session) {
        return jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session);
    }

    private String workspaceOf(String session) {
        return jdbc.queryForObject("SELECT workspace_id FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session);
    }

    private int delivered(String session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = 'child_run' AND delivery_state = 'consumed'", Integer.class, tenant, session);
    }

    /** Like {@link #delivered}, but a crash may also have cost the last mark of a result that the model has read. */
    private int received(String session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = 'child_run' AND delivery_state IN ('accepted', 'consumed')", Integer.class, tenant, session);
    }

    private JsonNode request(String method, String path, Object body, int expected) throws Exception {
        HttpResponse<String> response = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(30)).header("Content-Type", "application/json")
                .header("X-Qwen-Tenant-Id", tenant).header("Idempotency-Key", "request-" + ++keys)
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    @AfterEach
    void stop() throws Exception {
        try {
            if (harness != null) {
                harness.descendants().forEach(ProcessHandle::destroyForcibly);
                harness.destroyForcibly();
                assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
            }
        } finally {
            try {
                if (spring != null) {
                    spring.close();
                }
            } finally {
                HostedDurableWorkers.stop(temporary.resolve("broker"), json);
                if (relay != null) {
                    relay.close();
                }
                if (packageLinks != null) {
                    packageLinks.stop(0);
                }
                if (model != null) {
                    model.stop(0);
                    modelExecutor.shutdownNow();
                }
                if (database != null) {
                    database.close();
                }
                if (extensionRoot != null) {
                    HostedGateTestSupport.removeCgroup(extensionRoot);
                }
            }
        }
    }
}
