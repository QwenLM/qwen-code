package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.channel.PrWatchOperations;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.ImportMetadata;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelRouteRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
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
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.awaitHarnessContract;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.clearAttachments;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.connectorHolding;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.AdditionalAnswers.delegatesTo;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

class HostedPublicWorkspaceIT {
    private static final String TOKEN = "g0-local-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String PARK_IMAGE =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRs8AAAAASUVORK5CYII=";
    private static final String PARK_INPUT = "G0_PARK_ACTION";
    private static final String WORK_POLL = "/internal/managed-harness-work/v1/poll";
    private static final String WORK_REPLY = "/internal/managed-harness-work/v1/requests/";
    private static final String WORK_ABANDON = "/internal/managed-harness-work/v1/claims:abandon";
    private static final Duration PULL_ONLY_CLAIM_DEADLINE = Duration.ofSeconds(20);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    // Holds the model reply to a G0_CANCEL prompt so the test can cancel a running Turn.
    private volatile CountDownLatch heldReply = new CountDownLatch(1);
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process harness;
    private Process poolSuccessor;
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ServletWebServerApplicationContext pullReplica;
    private boolean pullQuestion;
    private volatile boolean dropPullClaim;
    private boolean dropPullCancel;
    // B alternates polls across both Java replicas so either replica learns B's contract and can dispatch.
    private boolean alternateSuccessorPolls;
    // When true, A holds free slots and B reports 0 so A claims epoch 1 before releasing to B.
    private volatile boolean initialClaimsByA;
    private volatile CountDownLatch predecessorPollWithoutSlots;
    // A pull-only claim deadline shorter than the default, for a case that waits it out.
    private Duration claimDeadline;
    private Duration successorIdleTimeout = Duration.ofSeconds(60);
    // P5.3: enable side queries, explicit model config and client-files relay in pull-only mode.
    private boolean pullChannelExtras;
    // P5.6: configure a two-model catalog in pull-only mode to verify startup options and initial model selection.
    private boolean pullModelCatalog;
    // P3.0 latency baseline on pull-only Sessions.
    private boolean latency;
    // Keyed by prompt marker: a held model reply, and the model call that each marker's Turn made.
    private final Map<String, CountDownLatch> latencyHolds = new ConcurrentHashMap<>();
    private final Map<String, CountDownLatch> latencyCalls = new ConcurrentHashMap<>();
    // Keyed by Session: when B's poll received its claim, and when B's writer acquisition succeeded.
    private final Map<String, Long> latencyClaims = new ConcurrentHashMap<>();
    private final Map<String, Long> latencyAcquires = new ConcurrentHashMap<>();
    // B stays alive but its polls stop reaching Java; the last reply it received starts its stall.
    private volatile boolean latencyPollsBlocked;
    // P5.0 and P5.1: once B stops, A's polls report their real free slots, so A can claim a Session through its demand.
    private volatile boolean recoveryClaimsByA;
    private volatile long latencyLastPoll;
    // P5.6: every writer acquisition per Session, as "writerId status".
    private final Map<String, List<String>> storeAcquires = new ConcurrentHashMap<>();
    // P5.6: B's polls report no free slot, so a lapsed reservation can go only to A.
    private volatile boolean successorFull;
    // P5.6: B was stopped on purpose, so a relay exchange it broke off is not a failure.
    private volatile boolean successorStopped;
    // P5.6: no create reaches B; the first copy B's poll was given is kept.
    private volatile boolean withholdCreates;
    private final AtomicReference<JsonNode> withheldCreate = new AtomicReference<>();
    // P5.6: no lifecycle /load for this Session reaches B; the first copy B's poll was given is kept.
    private volatile String withholdLifecycleLoadOf;
    private final AtomicReference<JsonNode> withheldLifecycleLoad = new AtomicReference<>();
    private final java.util.Queue<JsonNode> injectedSuccessorRequests = new java.util.concurrent.ConcurrentLinkedQueue<>();
    private final Map<String, java.util.concurrent.CompletableFuture<PullReply>> injectedSuccessorReplies =
            new ConcurrentHashMap<>();
    // P5.6: holds a side-query model reply so its holder can release the Session mid-query.
    private volatile CountDownLatch holdSideQuery;
    private final CountDownLatch sideQueryReached = new CountDownLatch(1);
    // P5.6: a writer acquisition for this Session waits at the store relay until released.
    private volatile String heldAcquireOf;
    private final CountDownLatch acquireReached = new CountDownLatch(1);
    private final CountDownLatch acquireReleased = new CountDownLatch(1);
    // P5.6: the first request for heldAcquireOf that B's poll received.
    private final AtomicReference<JsonNode> deliveredDuringLoad = new AtomicReference<>();
    // A rolling upgrade: three Harnesses claim, and an upgraded one advertises one more lifecycle profile.
    private boolean rolling;
    // While set, old Harnesses poll only the primary and upgraded ones only the replica.
    private volatile boolean rollingSplit;
    private volatile Set<String> rollingFull = Set.of();
    private final Set<String> rollingUpgraded = ConcurrentHashMap.newKeySet();
    private final Map<String, RollingHarness> rollingHarnesses = new ConcurrentHashMap<>();
    // Per instance, its polls so far and those the relay has not yet answered that may take a claim.
    private final Map<String, AtomicInteger> rollingPolls = new ConcurrentHashMap<>();
    private final Map<String, AtomicInteger> rollingOpen = new ConcurrentHashMap<>();
    private final AtomicInteger successorPolls = new AtomicInteger();
    // B's polls the relay has received and not yet answered, counted before the block is read.
    private final AtomicInteger successorPollsInFlight = new AtomicInteger();
    private final Set<Integer> successorPollTargets = ConcurrentHashMap.newKeySet();
    private final AtomicReference<JsonNode> firstPullClaim = new AtomicReference<>();
    private final AtomicReference<JsonNode> reofferedPullClaim = new AtomicReference<>();
    private final AtomicReference<String> lostCancelPoll = new AtomicReference<>();
    private final AtomicReference<String> lostCancelReply = new AtomicReference<>();
    private final CountDownLatch cancelReplyRetried = new CountDownLatch(1);
    private volatile String pullCancelTurn;
    private final AtomicReference<HttpRequest> predecessorCommit = new AtomicReference<>();
    // The latest successful journal commit of each writer, for the late-writer control.
    private final Map<String, HttpRequest> latestCommits = new ConcurrentHashMap<>();
    private JdbcTemplate jdbc;
    private int port;
    private Path decoy;
    private String node;
    private boolean approvals;
    private boolean shell;
    private String parkedShellOutcome;
    private String parkingSlice;
    private HostedLifecycleRelay parkingStore;
    private Process parkingReplica;
    private final AtomicInteger parkMarkers = new AtomicInteger();
    private Path hookRoot;
    private boolean definitionApproval;
    private String shellDecision = "allow";
    private boolean durableClose;
    private boolean confined;
    private boolean filesLifecycleV2;
    private boolean shellLifecycleV2;
    private boolean publicChildren;
    private boolean publicChildBackground;
    private boolean publicChildQuestions;
    private boolean restarted;
    private boolean publicChildFallback;
    private boolean personalMemory;
    private boolean holdRuntimeStartup;
    private boolean coldApprovalReplica;
    private final Map<String, Map<String, Object>> memoryEntries = new java.util.concurrent.ConcurrentHashMap<>();
    private final AtomicInteger memoryRequests = new AtomicInteger();
    private final AtomicInteger memoryWrites = new AtomicInteger();
    private final String memoryFact = "Personal preference " + UUID.randomUUID() + ": use concise Chinese answers.";
    private Map<String, byte[]> publicationObjects;
    private String shellFault;
    private HttpServer storeRelay;
    private ExecutorService relayExecutor;
    private ExecutorService modelExecutor;
    private HostedShellOutputProbe shellProbe;
    private Map<String, Object> faultSession;
    private final List<byte[]> receiptRequests = new CopyOnWriteArrayList<>();
    private final AtomicInteger validatedReceiptResponses = new AtomicInteger();
    private final AtomicInteger receiptRestoreRefusals = new AtomicInteger();
    private final java.util.Set<String> answered = new java.util.HashSet<>();
    // Sessions whose first approval was answered by the operator who is not
    // the Session owner, proving R1's second-operator handoff.
    private final java.util.Set<String> operatorAnswered = new java.util.HashSet<>();
    private final java.util.Set<String> fixedAnswered = new java.util.HashSet<>();

    @Test
    @Timeout(180)
    void structuredQuestionSurvivesJavaAndHarnessRestart() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        shell = true;
        approvals = true;
        definitionApproval = true;
        var roots = boot();
        register("workspace-0", "storage-0");
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create",
                Map.of("agentId", "qwen-code", "idempotencyKey", "question-session", "input", List.of(),
                        "approvalMode", "yolo", "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "question-session", "actor", 202).path("sessionId").asText();
        String turn = request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", session, "idempotencyKey", "question-turn",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_USER_QUESTION"))),
                "question-turn", "actor", 202).path("turnId").asText();
        JsonNode waiting = await().atMost(Duration.ofSeconds(45)).until(() -> {
            assertThat(modelFailure.get()).isNull();
            return request("GET", "/v1/agents/sessions/" + session + "/actions", null, null, "actor", 200).path("data").path(0);
        }, action -> "question".equals(action.path("kind").asText()));
        assertThat(waiting.path("tool_name").asText()).isEqualTo("ask_user_question");
        assertThat(waiting.at("/questions/0/options/1/id").asText()).isEqualTo("q1o2");
        assertThat(modelRequests).hasSize(1);
        int brokerPort = port;
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        spring.close();
        restarted = true;
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        startSpring(cli, roots);
        startHarness(cli, brokerPort);
        awaitHarnessContract(spring);
        JsonNode refreshed = request("POST", "/api/agent/web-shell/v1/actions/query", Map.of("sessionId", session), null, "actor", 200)
                .path("data").get(0);
        assertThat(refreshed.path("actionId")).isEqualTo(waiting.path("id"));
        assertThat(refreshed.path("inputRevision")).isEqualTo(waiting.path("input_revision"));
        assertThat(refreshed.path("questions").get(0).path("prompt")).isEqualTo(waiting.path("questions").get(0).path("prompt"));
        Map<String, Object> response = Map.of("kind", "question", "inputRevision", refreshed.path("inputRevision").asLong(),
                "policyRevision", refreshed.path("policyRevision").asText(),
                "answers", List.of(Map.of("questionId", "q1", "optionIds", List.of("q1o2", "q1o1"), "text", "Custom 中😀")));
        Map<String, Object> body = Map.of("sessionId", session, "actionId", refreshed.path("actionId").asText(),
                "idempotencyKey", "question-answer", "response", response);
        String operation = request("POST", "/api/agent/web-shell/v1/actions/respond", body, "question-answer", "actor", 202)
                .path("operationId").asText();
        assertThat(request("POST", "/api/agent/web-shell/v1/actions/respond", body, "question-answer", "actor", 202)
                .path("operationId").asText()).isEqualTo(operation);
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request("GET", "/v1/agents/sessions/" + session + "/operations/" + operation,
                    null, null, "actor", 200).path("status").asText()).isEqualTo("completed");
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    String.class, tenant, session, turn)).isEqualTo("COMPLETED");
        });
        assertThat(modelRequests).hasSize(2);
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request("POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", session), null, "actor", 200)
                    .toString()).contains("G0_USER_QUESTION_DONE");
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?", Long.class, session)).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @Timeout(150)
    void pollingSuccessorResumesParkedQuestionAcrossJavaReplicasOnMySql(boolean loseClaimReply) throws Exception {
        pullQuestion = true;
        initialClaimsByA = true;
        dropPullClaim = loseClaimReply;
        approvals = true;
        shell = true;
        definitionApproval = true;
        boot();
        register("workspace-0", "storage-0");
        String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "pull-question-session", "actor", 202).path("id").asText();
        String route = "/v1/agents/sessions/" + session;
        String turn = request("POST", route + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "G0_USER_QUESTION"))),
                "pull-question-turn", "actor", 202).path("turn_id").asText();

        var placements = spring.getBean(HarnessPlacementStore.class);
        var parkedAction = new AtomicReference<HostedParkedAction>();
        await().atMost(Duration.ofSeconds(40)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    parkedAction.set(HostedParkedAction.read(jdbc, tenant, session, turn));
                    assertThat(placements.get(tenant, session).state()).isEqualTo("RELEASED");
                });
        var original = placements.get(tenant, session);
        var parked = parkedAction.get();
        assertThat(original.instanceId()).isEqualTo("pool-a");
        assertThat(modelRequests).hasSize(1);
        assertThat(predecessorCommit.get()).as("A's successful journal commit").isNotNull();
        assertPoolMembersAccepting();
        handClaimsToSuccessor();

        String actionRoute = route + "/actions/" + parked.actionId();
        JsonNode action = request("GET", actionRoute, null, null, "actor", 200);
        assertThat(action.path("tool_name").asText()).isEqualTo("ask_user_question");
        assertThat(action.at("/questions/0/options/1/id").asText()).isEqualTo("q1o2");
        var answer = Map.of("kind", "question", "input_revision", action.path("input_revision").asLong(),
                "policy_revision", action.path("policy_revision").asText(), "answers", List.of(
                        Map.of("question_id", "q1", "option_ids", List.of("q1o2", "q1o1"), "text", "Custom 中😀")));
        String decision = actionRoute + "/responses";
        String operation = request("POST", decision, answer, "pull-question-answer", "actor", 202).path("id").asText();
        int replicaPort = pullReplica.getWebServer().getPort();
        JsonNode duplicate = request(replicaPort, "POST", decision, answer, "pull-question-answer", "actor", 202);
        assertThat(duplicate.path("id").asText()).isEqualTo(operation);
        assertThat(duplicate.path("replayed").asBoolean()).isTrue();

        await().atMost(Duration.ofSeconds(55)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request(replicaPort, "GET", route + "/operations/" + operation, null, null, "actor", 200)
                    .path("status").asText()).isEqualTo("completed");
            parked.assertSettled(jdbc, tenant, session, turn, "COMPLETED", "turn.completed");
        });
        var successor = placements.get(tenant, session);
        assertThat(successor.instanceId()).isEqualTo("pool-b");
        assertThat(successor.epoch()).isEqualTo(original.epoch() + 1);
        JsonNode claim = firstPullClaim.get();
        assertThat(claim).as("a claim served by the second Java replica").isNotNull();
        assertThat(claim.path("sessionId").asText()).isEqualTo(session);
        assertThat(claim.path("placementEpoch").asLong()).isEqualTo(successor.epoch());
        if (loseClaimReply) {
            JsonNode reoffered = reofferedPullClaim.get();
            assertThat(reoffered).as("a fresh poll recovered the lost reply").isNotNull();
            assertThat(reoffered.path("sessionId").asText()).isEqualTo(session);
            assertThat(reoffered.path("placementEpoch")).isEqualTo(claim.path("placementEpoch"));
            assertThat(reoffered.path("reservedUntil")).isEqualTo(claim.path("reservedUntil"));
        }
        assertThat(jdbc.queryForMap("""
                SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session
                WHERE tenant_id = ? AND session_id = ?
                """, tenant, session)).containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(jdbc.queryForObject("""
                SELECT writer_id FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?
                    AND head_kind = 'MANAGED_SESSION'
                """, String.class, tenant, session)).isEqualTo(successor.bootId());

        var late = http.send(predecessorCommit.get(), HttpResponse.BodyHandlers.ofString());
        assertThat(late.statusCode()).isEqualTo(403);
        assertThat(json.readTree(late.body()).at("/error/code").asText()).isEqualTo("writer_credential_invalid");
        assertThat(modelRequests).hasSize(2);
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                assertThat(request(replicaPort, "POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", session),
                        null, "actor", 200).toString()).contains("G0_USER_QUESTION_DONE"));
        assertPoolMembersAccepting();
    }

    @Test
    @Timeout(210)
    void anOutOfPoolPollerServesTheParkedQuestionAndACancelOnlyThroughItsPollOnMySql() throws Exception {
        pullQuestion = true;
        initialClaimsByA = true;
        // The first claim reply is lost, so the claim is built twice: on each Java replica, for a poller neither knew.
        dropPullClaim = true;
        dropPullCancel = true;
        approvals = true;
        shell = true;
        definitionApproval = true;
        boot();
        register("workspace-0", "storage-0");
        String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "channel-question-session", "actor", 202).path("id").asText();
        String route = "/v1/agents/sessions/" + session;
        String turn = request("POST", route + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "G0_USER_QUESTION"))),
                "channel-question-turn", "actor", 202).path("turn_id").asText();

        var placements = spring.getBean(HarnessPlacementStore.class);
        var parkedAction = new AtomicReference<HostedParkedAction>();
        await().atMost(Duration.ofSeconds(40)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    parkedAction.set(HostedParkedAction.read(jdbc, tenant, session, turn));
                    assertThat(placements.get(tenant, session).state()).isEqualTo("RELEASED");
                });
        var original = placements.get(tenant, session);
        var parked = parkedAction.get();
        assertThat(original.instanceId()).isEqualTo("pool-a");
        handClaimsToSuccessor();
        String eventsRoute = route + "/events";
        long cursor = publicEvents(port, eventsRoute, 0, event -> turn.equals(event.path("turn_id").asText()))
                .getLast().path("sequence").asLong();
        assertThat(cursor).isPositive();

        String actionRoute = route + "/actions/" + parked.actionId();
        JsonNode action = request("GET", actionRoute, null, null, "actor", 200);
        var answer = Map.of("kind", "question", "input_revision", action.path("input_revision").asLong(),
                "policy_revision", action.path("policy_revision").asText(), "answers", List.of(
                        Map.of("question_id", "q1", "option_ids", List.of("q1o2", "q1o1"), "text", "Custom 中😀")));
        String operation = request("POST", actionRoute + "/responses", answer, "channel-question-answer", "actor", 202)
                .path("id").asText();
        int replicaPort = pullReplica.getWebServer().getPort();
        await().atMost(Duration.ofSeconds(55)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request(replicaPort, "GET", route + "/operations/" + operation, null, null, "actor", 200)
                    .path("status").asText()).isEqualTo("completed");
            parked.assertSettled(jdbc, tenant, session, turn, "COMPLETED", "turn.completed");
        });
        var successor = placements.get(tenant, session);
        assertThat(successor.instanceId()).isEqualTo("pool-b");
        assertThat(successor.epoch()).isEqualTo(original.epoch() + 1);
        var resumed = publicEvents(replicaPort, eventsRoute, cursor, event -> event.path("terminal").asBoolean());
        var terminal = resumed.getLast();
        assertThat(terminal.path("type").asText()).isEqualTo("turn.completed");
        assertThat(terminal.path("turn_id").asText()).isEqualTo(turn);
        assertThat(resumed).extracting(event -> event.path("sequence").asLong()).containsExactlyElementsOf(
                jdbc.queryForList("SELECT sequence_id FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND sequence_id > ? AND sequence_id <= ? ORDER BY sequence_id",
                        Long.class, tenant, session, cursor, terminal.path("sequence").asLong()));
        assertThat(modelRequests).hasSize(2);
        assertThat(jdbc.queryForObject("SELECT is_harness_pull_held FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Integer.class, tenant, session)).isEqualTo(1);
        JsonNode claim = firstPullClaim.get();
        assertThat(claim).as("a claim for the poller Java was never configured with").isNotNull();
        assertThat(claim.path("placementEpoch").asLong()).isEqualTo(successor.epoch());
        assertThat(reofferedPullClaim.get()).as("a fresh poll recovered the lost reply").isNotNull();
        assertThat(reofferedPullClaim.get().path("placementEpoch")).isEqualTo(claim.path("placementEpoch"));
        assertThat(reofferedPullClaim.get().path("reservedUntil")).isEqualTo(claim.path("reservedUntil"));
        // Java has no address for B: the decision and the Turn's events travelled through its poll.
        var items = jdbc.queryForList("SELECT method, path, state, reply_status FROM ma_harness_request"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(items).anySatisfy(item -> {
            assertThat(item).containsEntry("state", "ANSWERED")
                    .containsEntry("path", "/session/" + session + "/events/push");
            assertThat(((Number) item.get("reply_status")).intValue()).isEqualTo(202);
        });
        assertThat(items).allSatisfy(item -> assertThat((String) item.get("path")).doesNotEndWith("/events"));
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                assertThat(request(replicaPort, "POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", session),
                        null, "actor", 200).toString()).contains("G0_USER_QUESTION_DONE"));

        // Drop a cancel before it reaches B, then drop B's reply to the retried cancel.
        int beforeCancel = modelRequests.size();
        String heldTurn = request("POST", route + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "G0_CANCEL"))),
                "channel-cancel-turn", "actor", 202).path("turn_id").asText();
        pullCancelTurn = heldTurn;
        await().atMost(Duration.ofSeconds(60)).until(() -> modelRequests.size() > beforeCancel);
        request("POST", route + "/events", Map.of("type", "agent.session.cancel", "turn_id", heldTurn),
                "channel-cancel", "actor", 202);
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(lostCancelPoll.get()).isNotNull();
            assertThat(lostCancelReply.get()).isNotNull().isNotEqualTo(lostCancelPoll.get());
            assertThat(cancelReplyRetried.getCount()).isZero();
            assertThat(turnStatus(session, heldTurn)).isEqualTo("CANCELLED");
        });
        heldReply.countDown();
        heldReply = new CountDownLatch(1);
        assertThat(placements.get(tenant, session).instanceId()).isEqualTo("pool-b");
        assertThat(jdbc.queryForList("SELECT event_type FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ? AND event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')",
                String.class, tenant, session, heldTurn)).containsExactly("turn.cancelled");
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request WHERE tenant_id = ?"
                + " AND session_id = ? AND request_id IN (?, ?) AND reply_status IS NULL",
                String.class, tenant, session, lostCancelPoll.get(), lostCancelReply.get()))
                .containsExactlyInAnyOrder(lostCancelPoll.get(), lostCancelReply.get());
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(180)
    void anOutOfPoolPollerPlacesANewSessionByClaimOnMySql() throws Exception {
        pullQuestion = true;
        alternateSuccessorPolls = true;
        boot();
        register("workspace-0", "storage-0");
        int replicaPort = pullReplica.getWebServer().getPort();
        // A Java replica places a new Session by claim only once B, the one poller with a free slot, has polled it.
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(successorPollTargets).containsExactlyInAnyOrder(port, replicaPort);
        });
        String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "first-placement-session", "actor", 202).path("id").asText();
        String route = "/v1/agents/sessions/" + session;
        String turn = request("POST", route + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "G0_FIRST_PLACEMENT"))),
                "first-placement-turn", "actor", 202).path("turn_id").asText();
        await().atMost(Duration.ofSeconds(90)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
                });

        var placement = spring.getBean(HarnessPlacementStore.class).get(tenant, session);
        assertThat(placement.instanceId()).isEqualTo("pool-b");
        assertThat(placement.epoch()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT is_harness_pull_held FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Integer.class, tenant, session)).isEqualTo(1);
        JsonNode claim = firstPullClaim.get();
        assertThat(claim).as("a placement-only claim for the poller Java was never configured with").isNotNull();
        assertThat(claim.path("sessionId").asText()).isEqualTo(session);
        assertThat(claim.path("placementEpoch").asLong()).isEqualTo(1);
        assertThat(claim.path("load").isNull()).isTrue();
        // The create reached B only through its poll, and the Turn's events came back through ingest.
        assertThat(jdbc.queryForList("SELECT path FROM ma_harness_request WHERE tenant_id = ? AND session_id = ?"
                + " AND state = 'ANSWERED'", String.class, tenant, session)).contains("/session");
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                assertThat(request("POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", session),
                        null, "actor", 200).toString()).contains("G0_DONE"));
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * P5.1: with no pool member, both Java replicas take the feature contract from the pollers, B places and serves a
     * new Session through its polls, and a Turn that no poller claims fails at the claim deadline until A frees a slot.
     */
    @Test
    @Timeout(300)
    void aPoolWithoutMembersServesThroughPollsAndBoundsAnUnclaimedWaitOnMySql() throws Exception {
        claimDeadline = PULL_ONLY_CLAIM_DEADLINE;
        bootPullOnly();

        // A new Session is placed by B's claim, and its later Turn reaches B through its poll as well.
        String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "pull-only-session", "actor", 202).path("id").asText();
        String route = "/v1/agents/sessions/" + session;
        var placements = spring.getBean(HarnessPlacementStore.class);
        List<String> served = new ArrayList<>();
        for (String marker : List.of("G0_PULL_ONLY_FIRST", "G0_PULL_ONLY_NEXT")) {
            String turn = request("POST", route + "/events", Map.of("type", "agent.session.input.message",
                    "input", List.of(Map.of("type", "input_text", "text", marker))),
                    "pull-only-turn-" + served.size(), "actor", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(90)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                    .untilAsserted(() -> {
                        assertThat(modelFailure.get()).isNull();
                        assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
                    });
            var placement = placements.get(tenant, session);
            assertThat(placement.instanceId()).isEqualTo("pool-b");
            assertThat(placement.epoch()).isEqualTo(1);
            served.add(turn);
        }
        JsonNode claim = firstPullClaim.get();
        assertThat(claim.path("sessionId").asText()).isEqualTo(session);
        assertThat(claim.path("load").isNull()).isTrue();
        assertThat(jdbc.queryForList("SELECT path FROM ma_harness_request WHERE tenant_id = ? AND session_id = ?"
                + " AND state = 'ANSWERED'", String.class, tenant, session)).contains("/session");
        for (String turn : served) {
            assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
        }

        // No eligible poller: B's polls stop reaching Java, and A's report no free slot. A poll of B's already
        // waiting in Java could still take the next claim, so it ends first.
        latencyPollsBlocked = true;
        await().atMost(Duration.ofSeconds(30)).until(() -> successorPollsInFlight.get() == 0);
        String waiting = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "pull-only-waiting-session", "actor", 202).path("id").asText();
        long accepted = System.nanoTime();
        String unclaimed = request("POST", "/v1/agents/sessions/" + waiting + "/events",
                Map.of("type", "agent.session.input.message",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_PULL_ONLY_UNCLAIMED"))),
                "pull-only-unclaimed", "actor", 202).path("turn_id").asText();
        await().atMost(Duration.ofSeconds(15)).until(() -> jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? AND harness_claim_requested_at IS NOT NULL",
                Long.class, tenant, waiting) == 1);
        await().atMost(PULL_ONLY_CLAIM_DEADLINE.plusSeconds(30)).pollInterval(Duration.ofMillis(200))
                .until(() -> "FAILED".equals(turnStatus(waiting, unclaimed)));
        Duration waited = Duration.ofNanos(System.nanoTime() - accepted);
        System.out.println("P5_1_NO_POLLER waitedMs=" + waited.toMillis());
        assertThat(waited).isBetween(PULL_ONLY_CLAIM_DEADLINE.minusSeconds(1), PULL_ONLY_CLAIM_DEADLINE.plusSeconds(12));
        assertThat(jdbc.queryForObject("SELECT error_code FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", String.class, tenant, waiting, unclaimed))
                .isEqualTo("hosted_harness_capacity_unavailable");
        assertThat(terminalEvents(waiting, unclaimed)).containsExactly("turn.failed");
        assertThat(placements.get(tenant, waiting)).isNull();
        assertThat(placements.unclaimedDemandAgeMillis(tenant, waiting)).isNull();

        // The failed Turn left no demand. Once a poller frees a slot, it claims the next Turn's, and that completes.
        recoveryClaimsByA = true;
        String recovered = request("POST", "/v1/agents/sessions/" + waiting + "/events",
                Map.of("type", "agent.session.input.message",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_PULL_ONLY_RECOVERED"))),
                "pull-only-recovered", "actor", 202).path("turn_id").asText();
        await().atMost(Duration.ofSeconds(90)).failFast(() -> "FAILED".equals(turnStatus(waiting, recovered)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    assertThat(turnStatus(waiting, recovered)).isEqualTo("COMPLETED");
                });
        assertThat(placements.get(tenant, waiting).instanceId()).isEqualTo("pool-a");
        assertThat(terminalEvents(waiting, recovered)).containsExactly("turn.completed");

        // Java has no address for either Harness: no direct call and no private event stream reached them.
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * P5.2: with no pool member, a Session no Harness holds is closed, and another deleted: a poller claims each
     * under its operation's claim without loading it, and the operation's own calls reach the claimer through its poll.
     */
    @Test
    @Timeout(300)
    void aPoolWithoutMembersClosesAndDeletesSessionsNoHarnessHoldsOnMySql() throws Exception {
        // The Harness advertises its lifecycle v2 profiles, which the close of an active Session requires.
        shellLifecycleV2 = true;
        successorIdleTimeout = Duration.ofSeconds(5);
        bootPullOnly();
        var placements = spring.getBean(HarnessPlacementStore.class);
        Map<String, String> sessions = new LinkedHashMap<>();
        for (String kind : List.of("CLOSE", "DELETE")) {
            String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                    "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                    "pull-only-" + kind + "-session", "actor", 202).path("id").asText();
            String turn = request("POST", "/v1/agents/sessions/" + session + "/events",
                    Map.of("type", "agent.session.input.message",
                            "input", List.of(Map.of("type", "input_text", "text", "G0_PULL_ONLY_" + kind))),
                    "pull-only-" + kind + "-turn", "actor", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(90)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                    .untilAsserted(() -> {
                        assertThat(modelFailure.get()).isNull();
                        assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
                    });
            sessions.put(kind, session);
        }
        // Both Sessions must actually be released by B before either operation starts.
        await().atMost(Duration.ofSeconds(120)).until(() -> sessions.values().stream()
                .allMatch(session -> "RELEASED".equals(placements.get(tenant, session).state())));

        for (var entry : sessions.entrySet()) {
            String kind = entry.getKey();
            String session = entry.getValue();
            String route = "/v1/agents/sessions/" + session;
            long released = placements.get(tenant, session).epoch();
            String operation = ("CLOSE".equals(kind)
                    ? request("POST", route + "/close", null, "pull-only-" + kind, "actor", 202)
                    : request("DELETE", route, null, "pull-only-" + kind, "actor", 202)).path("id").asText();
            await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                assertThat(request("GET", route + "/operations/" + operation, null, null, "actor", 200)
                        .path("status").asText()).isEqualTo("completed");
            });
            assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session)).isEqualTo("CLOSE".equals(kind) ? "CLOSED" : "DELETED");
            assertThat(placements.get(tenant, session).epoch()).isGreaterThan(released);
        }
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * P5.3: with no pool member, side queries and client-files registration run through the holder channel on both
     * held and released Sessions, and ma_harness_request stores none of their credentials.
     */
    @Test
    @Timeout(300)
    void aPoolWithoutMembersServesSideQueriesAndClientFilesWithoutStoringTokensOnMySql() throws Exception {
        pullChannelExtras = true;
        bootPullOnly();
        for (var instance : List.of(spring, pullReplica)) {
            var connector = instance.getBean(HarnessConnector.class);
            assertThat(connector.supportsSideQueries()).isTrue();
            assertThat(connector.supportsClientFiles()).isTrue();
        }
        var placements = spring.getBean(HarnessPlacementStore.class);
        Map<String, Object> modelConfig = Map.of(
                "protocol", "openai",
                "model", "g0-fixture",
                "base_url", "http://127.0.0.1:" + model.getAddress().getPort() + "/v1",
                "api_key", "fake-local-key");
        Map<String, String> sessions = new LinkedHashMap<>();
        // Open the two Sessions that will age out first so HELD stays fresh while they approach B's 60-second idle limit.
        for (String kind : List.of("RELEASED_QUERY", "RELEASED_FILES", "HELD")) {
            String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                    "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child"),
                    "model_config", modelConfig), "pull-only-p53-" + kind, "actor", 202).path("id").asText();
            String turn = request("POST", "/v1/agents/sessions/" + session + "/events",
                    Map.of("type", "agent.session.input.message",
                            "input", List.of(Map.of("type", "input_text", "text", "G0_PULL_ONLY_P53_" + kind))),
                    "pull-only-p53-turn-" + kind, "actor", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(90)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                    .untilAsserted(() -> {
                        assertThat(modelFailure.get()).isNull();
                        assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
                    });
            sessions.put(kind, session);
        }

        // Held Session: both side query and client-files registration reach the live pull holder over its channel.
        String held = sessions.get("HELD");
        assertThat(request("GET", "/v1/agents/sessions/" + held + "/side-queries/context", null, null, "actor", 200)
                .path("generation_available").asBoolean()).isTrue();
        runPullSideQuery(held, "p53-sq-held", "P53 held question");
        registerAndUnregisterPullClientFiles(held, "conn-p53-held");

        // Wait once for B's 60-second idle timeout to release both remaining Sessions, then exercise claim-on-demand.
        String releasedQuery = sessions.get("RELEASED_QUERY");
        String releasedFiles = sessions.get("RELEASED_FILES");
        await().atMost(Duration.ofSeconds(120)).until(() -> List.of(releasedQuery, releasedFiles).stream()
                .allMatch(session -> "RELEASED".equals(placements.get(tenant, session).state())));

        long releasedQueryEpoch = placements.get(tenant, releasedQuery).epoch();
        runPullSideQuery(releasedQuery, "p53-sq-released", "P53 released question");
        assertThat(placements.get(tenant, releasedQuery).epoch()).isGreaterThan(releasedQueryEpoch);

        long releasedFilesEpoch = placements.get(tenant, releasedFiles).epoch();
        registerAndUnregisterPullClientFiles(releasedFiles, "conn-p53-released");
        assertThat(placements.get(tenant, releasedFiles).epoch()).isGreaterThan(releasedFilesEpoch);

        // Every stored holder-channel exchange must be free of writer, store, side-query claim and client-files tokens.
        List<Map<String, Object>> stored = jdbc.queryForList(
                "SELECT path, state, body FROM ma_harness_request WHERE tenant_id = ?", tenant);
        List<String> answeredPaths = stored.stream()
                .filter(row -> "ANSWERED".equals(row.get("state")))
                .map(row -> (String) row.get("path")).toList();
        assertThat(answeredPaths).contains("/side-queries", "/session/" + held + "/client-files",
                "/session/" + releasedFiles + "/client-files");
        for (Map<String, Object> row : stored) {
            byte[] bytes = (byte[]) row.get("body");
            if (bytes == null || bytes.length == 0) {
                continue;
            }
            String path = (String) row.get("path");
            String raw = new String(bytes, StandardCharsets.UTF_8);
            assertThat(raw).as("stored body for %s must not contain Harness token", path).doesNotContain(TOKEN);
            JsonNode body = json.readTree(bytes);
            assertThat(body.path("managedSessionStore").has("writerToken"))
                    .as("stored body for %s must not contain writerToken", path).isFalse();
            if (path.startsWith("/side-queries")) {
                assertThat(body.path("claim").has("token"))
                        .as("stored body for %s must not contain claim.token", path).isFalse();
                assertThat(body.path("store").has("token"))
                        .as("stored body for %s must not contain store.token", path).isFalse();
            } else if (path.endsWith("/client-files") && "register".equals(body.path("action").asText())) {
                assertThat(body.has("token"))
                        .as("stored body for %s must not contain client-files token", path).isFalse();
                assertThat(body.path("tokenNonce").asText()).isNotBlank();
            }
        }
        assertThat(modelFailure.get()).isNull();
    }

    private void runPullSideQuery(String session, String key, String question) throws Exception {
        String queryId = request("POST", "/v1/agents/sessions/" + session + "/side-queries",
                Map.of("kind", "btw", "question", question), key, "actor", 200).path("query_id").asText();
        assertThat(queryId).isNotBlank();
        await().atMost(Duration.ofSeconds(90)).failFast(() -> {
            String status = request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                    null, null, "actor", 200).path("status").asText();
            return "failed".equals(status) || "interrupted".equals(status);
        }).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            JsonNode query = request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                    null, null, "actor", 200);
            assertThat(query.path("status").asText()).isEqualTo("completed");
            assertThat(query.path("text").asText()).isEqualTo("P53_SIDE_QUERY_ANSWER");
        });
    }

    private void registerAndUnregisterPullClientFiles(String session, String connectionId) throws Exception {
        var registering = http.sendAsync(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                        + "/api/agent/web-shell/v1/client-files/register"))
                .timeout(Duration.ofSeconds(60))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-G0-Fixture-Actor", "actor")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(
                        Map.of("sessionId", session, "connectionId", connectionId))))
                .build(), HttpResponse.BodyHandlers.ofString());
        await().atMost(Duration.ofSeconds(30)).failFast(() -> {
            if (registering.isDone()) {
                var finished = registering.join();
                if (finished.statusCode() != 200) {
                    throw new AssertionError("register failed: " + finished.statusCode() + " " + finished.body());
                }
            }
        }).until(() -> "active".equals(request("POST", "/api/agent/web-shell/v1/client-files/status",
                Map.of("sessionId", session), null, "actor", 200).path("state").asText()));
        var stream = http.sendAsync(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                        + "/api/agent/web-shell/v1/client-files/requests/stream"))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-G0-Fixture-Actor", "actor")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(
                        Map.of("sessionId", session, "generation", 1L, "connectionId", connectionId))))
                .build(), HttpResponse.BodyHandlers.ofInputStream());
        AtomicReference<InputStream> streamBody = new AtomicReference<>();
        Thread drainer = Thread.startVirtualThread(() -> {
            try {
                var streamResponse = stream.get(60, TimeUnit.SECONDS);
                assertThat(streamResponse.statusCode()).isEqualTo(200);
                streamBody.set(streamResponse.body());
                drainClientFilesRequests(session, 1L, connectionId, streamResponse.body());
            } catch (Exception ignored) {
                // Closed when registration completes or fails.
            }
        });
        try {
            var registered = registering.get(60, TimeUnit.SECONDS);
            assertThat(modelFailure.get()).isNull();
            assertThat(registered.statusCode()).as("register response: %s", registered.body()).isEqualTo(200);
            JsonNode payload = json.readTree(registered.body());
            assertThat(payload.has("token")).isFalse();
            assertThat(payload.path("generation").asLong()).isEqualTo(1L);
            assertThat(payload.path("toolCount").asInt()).isEqualTo(1);
            assertThat(request("POST", "/api/agent/web-shell/v1/client-files/unregister",
                    Map.of("sessionId", session, "connectionId", connectionId), null, "actor", 200)
                    .path("state").asText()).isEqualTo("closed");
        } finally {
            stream.cancel(true);
            InputStream open = streamBody.get();
            if (open != null) {
                open.close();
            }
            drainer.interrupt();
        }
    }

    private void drainClientFilesRequests(String session, long generation, String connectionId, InputStream source) {
        try (var reader = new BufferedReader(new InputStreamReader(source, StandardCharsets.UTF_8))) {
            String event = null;
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.startsWith("event:")) {
                    event = line.substring("event:".length()).trim();
                } else if (line.startsWith("data:") && "request".equals(event)) {
                    JsonNode request = json.readTree(line.substring("data:".length()).trim());
                    JsonNode payload = json.readTree(request.path("payloadJson").asText());
                    event = null;
                    if (!payload.has("id") || payload.path("id").isNull()) {
                        continue;
                    }
                    String method = payload.path("method").asText();
                    JsonNode idNode = payload.get("id");
                    Object result = "initialize".equals(method)
                            ? Map.of("protocolVersion", "2024-11-05", "capabilities", Map.of("tools", Map.of()),
                                    "serverInfo", Map.of("name", "pull-browser", "version", "1.0.0"))
                            : Map.of("tools", List.of(Map.of("name", "read_file",
                                    "description", "Read a client file", "inputSchema", Map.of("type", "object"))));
                    ObjectNode response = json.createObjectNode().put("jsonrpc", "2.0");
                    response.set("id", idNode);
                    response.set("result", json.valueToTree(result));
                    request("POST", "/api/agent/web-shell/v1/client-files/responses", Map.of(
                            "sessionId", session, "generation", generation, "connectionId", connectionId,
                            "rpcRequestId", idNode.asText(), "responseJson", json.writeValueAsString(response)),
                            null, "actor", 200);
                }
            }
        } catch (Exception ignored) {
            // Stream closed once registration settled.
        }
    }

    /** Boots both replicas in pull-only mode: B alternates polls across both replicas. */
    private void bootPullOnly() throws Exception {
        alternateSuccessorPolls = true;
        bootPollers();
        int replicaPort = pullReplica.getWebServer().getPort();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(successorPollTargets).containsExactlyInAnyOrder(port, replicaPort);
            for (var instance : List.of(spring, pullReplica)) {
                var connector = instance.getBean(HarnessConnector.class);
                assertThat(connector.awaitsContract()).isFalse();
                assertThat(connector.supportsEventIngest()).isTrue();
            }
        });
    }

    private void bootPollers() throws Exception {
        pullQuestion = true;
        // Both Java instances dispatch Turns, and only a durable local Runtime can be prepared by the Broker that
        // did not launch it; without it the other Broker's reconciliation stays UNKNOWN until its deadline.
        durableClose = true;
        boot();
        register("workspace-0", "storage-0");
    }

    private List<String> terminalEvents(String session, String turn) {
        return jdbc.queryForList("SELECT event_type FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ? AND event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')",
                String.class, tenant, session, turn);
    }

    /**
     * #18982: three Harnesses roll one by one to a version with one more capability while both Java replicas keep
     * running. The primary establishes the older contract in SQL, and the replica loads it from SQL before admitting
     * the first upgraded poller. First Turns complete before, during and after the mixed window, and the Session of a
     * draining old Harness moves to an upgraded one. -Dqwen.cli.previous-entry runs the old Harnesses from an earlier
     * build of the CLI.
     */
    @Test
    @Timeout(300)
    void aRollingHarnessUpgradeKeepsClaimsAvailableOnBothReplicasOnMySql() throws Exception {
        rolling = true;
        rollingSplit = true;
        // Each Harness that the rollout stops breaks off the exchanges it has open.
        successorStopped = true;
        bootPollers();
        startHarness(cliEntry(), port, "pool-c");
        var placements = spring.getBean(HarnessPlacementStore.class);
        var primary = spring.getBean(HarnessConnector.class);
        var replica = pullReplica.getBean(HarnessConnector.class);
        Set<String> all = Set.of("pool-a", "pool-b", "pool-c");
        awaitClaimers(primary, all);

        String held = rollingTurn("before", Set.of("pool-a"));
        var old = placements.get(tenant, held);

        upgradeHarness("pool-b");
        awaitClaimers(replica, Set.of("pool-b"));
        assertThat(primary.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
        assertThat(replica.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
        rollingTurn("split", Set.of("pool-b"));

        // Every Harness now polls both replicas: both share the active SQL contract and admit both versions.
        rollingSplit = false;
        for (var connector : List.of(primary, replica)) {
            awaitClaimers(connector, all);
            assertThat(connector.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
        }

        rollingFull = Set.of("pool-c");
        upgradeHarness("pool-a");
        assertThat(placements.get(tenant, held).state()).isEqualTo("RELEASED");
        String next = latencyTurn(held, "G0_ROLLING_NEXT");
        awaitCompleted(held, next);
        assertThat(terminalEvents(held, next)).containsExactly("turn.completed");
        var successor = placements.get(tenant, held);
        assertThat(successor.epoch()).isGreaterThan(old.epoch());
        assertThat(successor.bootId()).isIn(rollingHarnesses.get("pool-a").bootId(),
                rollingHarnesses.get("pool-b").bootId());
        var late = http.send(latestCommits.get(old.bootId()), HttpResponse.BodyHandlers.ofString());
        assertThat(late.statusCode()).as(late.body()).isEqualTo(403);
        assertThat(json.readTree(late.body()).at("/error/code").asText()).isEqualTo("writer_credential_invalid");

        rollingTurn("last-old", Set.of("pool-c"));
        upgradeHarness("pool-c");
        for (var connector : List.of(primary, replica)) {
            awaitClaimers(connector, all);
        }
        rollingTurn("after", all);
        assertOnlyPolled();
    }

    /** A new Session's first Turn, which only these Harnesses have a slot for. */
    private String rollingTurn(String key, Set<String> claimers) throws Exception {
        Set<String> full = new HashSet<>(rollingHarnesses.keySet());
        full.removeAll(claimers);
        rollingFull = Set.copyOf(full);
        // A poll already waiting in Java could still take the claim, so it ends first.
        await().atMost(Duration.ofSeconds(30)).until(() -> full.stream().allMatch(this::noOpenPoll));
        String session = latencySession("rolling-" + key);
        String turn = latencyTurn(session, "G0_ROLLING_" + key);
        awaitCompleted(session, turn);
        assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
        var placement = spring.getBean(HarnessPlacementStore.class).get(tenant, session);
        assertThat(placement.instanceId()).isIn(claimers);
        assertThat(placement.bootId()).isEqualTo(rollingHarnesses.get(placement.instanceId()).bootId());
        return session;
    }

    /** Drains one Harness until it holds nothing, stops it, and starts its upgraded replacement. */
    private void upgradeHarness(String instance) throws Exception {
        var previous = rollingHarnesses.get(instance);
        previous.process().destroy();
        var placements = spring.getBean(HarnessPlacementStore.class);
        await().atMost(Duration.ofSeconds(60)).until(() -> noOpenPoll(instance)
                && !placements.hasUnreleasedOwnership(instance, previous.bootId()));
        assertThat(previous.process().waitFor(30, TimeUnit.SECONDS)).isTrue();
        rollingUpgraded.add(instance);
        startHarness(cliEntry(), port, instance);
    }

    private boolean noOpenPoll(String instance) {
        var open = rollingOpen.get(instance);
        return open == null || open.get() == 0;
    }

    private void awaitClaimers(HarnessConnector connector, Set<String> instances) {
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(instances).allMatch(instance -> connector.acceptsWorkPullClaims(instance,
                    rollingHarnesses.get(instance).bootId()));
        });
    }

    private record RollingHarness(Process process, String bootId) {
    }

    /**
     * P5.6 gate: the reply carrying B's claim of a first placement is lost. B's next poll, on either replica, is
     * re-offered the same epoch and deadline, B acquires the writer once, both Turns settle once, and the public
     * stream resumes from the first Turn's cursor on the other replica. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateReoffersALostFirstPlacementClaimAndResumesThePublicStreamOnMySql() throws Exception {
        dropPullClaim = true;
        bootPullOnly();
        String session = latencySession("gate-reoffer");
        String route = "/v1/agents/sessions/" + session + "/events";
        int replicaPort = pullReplica.getWebServer().getPort();
        long cursor = 0;
        for (String marker : List.of("G0_GATE_REOFFER_FIRST", "G0_GATE_REOFFER_NEXT")) {
            String turn = latencyTurn(session, marker);
            awaitCompleted(session, turn);
            var events = publicEvents(cursor == 0 ? port : replicaPort, route, cursor,
                    event -> turn.equals(event.path("turn_id").asText()) && event.path("terminal").asBoolean());
            long terminal = events.getLast().path("sequence").asLong();
            assertThat(events).extracting(event -> event.path("sequence").asLong()).containsExactlyElementsOf(
                    jdbc.queryForList("SELECT sequence_id FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                            + " AND sequence_id > ? AND sequence_id <= ? ORDER BY sequence_id",
                            Long.class, tenant, session, cursor, terminal));
            assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
            cursor = terminal;
        }
        var placement = spring.getBean(HarnessPlacementStore.class).get(tenant, session);
        assertThat(placement.instanceId()).isEqualTo("pool-b");
        assertThat(placement.epoch()).isEqualTo(1);
        JsonNode claim = firstPullClaim.get();
        assertThat(claim.path("sessionId").asText()).isEqualTo(session);
        assertThat(claim.path("load").isNull()).isTrue();
        assertThat(reofferedPullClaim.get()).as("a later poll re-offered the lost claim").isNotNull();
        assertThat(reofferedPullClaim.get().path("placementEpoch")).isEqualTo(claim.path("placementEpoch"));
        assertThat(reofferedPullClaim.get().path("reservedUntil")).isEqualTo(claim.path("reservedUntil"));
        assertThat(storeAcquires.get(session)).containsExactly(placement.bootId() + " 200");
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: the create of a first placement never reaches B, so B's reservation lapses without a writer. A
     * claims the next epoch and serves the Turn; the withheld create, run on B afterwards, is refused at writer
     * acquisition. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateFencesALateCreateAtTheNextEpochOnMySql() throws Exception {
        bootPullOnly();
        withholdCreates = true;
        String session = latencySession("gate-late-create");
        String turn = latencyTurn(session, "G0_GATE_LATE_CREATE");
        awaitCompleted(session, turn);
        assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
        var successor = spring.getBean(HarnessPlacementStore.class).get(tenant, session);
        assertThat(successor.instanceId()).isEqualTo("pool-a");
        assertThat(successor.epoch()).isEqualTo(2);

        // B runs the create it was owed at epoch 1 only now, after A has taken epoch 2.
        JsonNode create = withheldCreate.get();
        assertThat(create.path("sessionId").asText()).isEqualTo(session);
        var refused = sendDirectToSuccessor(create);
        System.out.println("P5_6_LATE_CREATE status=" + refused.statusCode() + " acquires="
                + storeAcquires.get(session) + " body=" + StringUtils.abbreviate(refused.body(), 400));
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(400);
        assertThat(storeAcquires.get(session)).filteredOn(acquire -> acquire.endsWith(" 200"))
                .containsExactly(successor.bootId() + " 200");
        assertThat(storeAcquires.get(session)).anyMatch(acquire -> acquire.endsWith(" 403"));
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: B departs leaving its clean suspension unreleased with a wake pending, as when it stops between
     * sealing and releasing, and Java has no member to reap the placement to. Wake recovery records demand through
     * the gate, A claims the next epoch, and B's grant is refused. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateRecoversAnExpiredSuspensionThroughAClaimOnMySql() throws Exception {
        bootPullOnly();
        var placements = spring.getBean(HarnessPlacementStore.class);
        String session = latencySession("gate-suspension");
        awaitCompleted(session, latencyTurn(session, "G0_GATE_SUSPENSION"));
        var owner = placements.get(tenant, session);
        assertThat(owner.instanceId()).isEqualTo("pool-b");
        // A poll of B's already waiting in Java could take the claim for a departed B, so it ends first.
        latencyPollsBlocked = true;
        await().atMost(Duration.ofSeconds(30)).until(() -> successorPollsInFlight.get() == 0);
        successorStopped = true;
        poolSuccessor.destroyForcibly();
        assertThat(poolSuccessor.waitFor(30, TimeUnit.SECONDS)).isTrue();
        var head = jdbc.queryForMap("SELECT workspace_id, journal_revision, writer_generation FROM ma_session_head"
                + " WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'", tenant, session);
        String workspace = (String) head.get("workspace_id");
        String grant = spring.getBean(WriterCredentialPolicy.class).issue(tenant, workspace, session,
                owner.instanceId(), owner.bootId(), owner.epoch());
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0, activation_phase = 'released',"
                + " activation_head_revision = journal_revision WHERE tenant_id = ? AND harness_session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'", tenant, session);
        spring.getBean(JdbcManagedSessionStore.class).sealWriter(tenant, session, grant,
                new ManagedSessionStoreModels.SealWriterRequest(workspace, owner.bootId(),
                        ((Number) head.get("writer_generation")).longValue(), new ManagedSessionStoreModels.WakeStamp(
                                ((Number) head.get("journal_revision")).longValue(), true, 0)));
        assertThat(placements.get(tenant, session).state()).isEqualTo("ACTIVE");

        recoveryClaimsByA = true;
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            var claimed = placements.get(tenant, session);
            assertThat(claimed.instanceId()).isEqualTo("pool-a");
            assertThat(claimed.epoch()).isEqualTo(owner.epoch() + 1);
            assertThat(storeAcquires.get(session)).contains(claimed.bootId() + " 200");
        });
        var stale = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                        + "/internal/managed-session-store/v1/sessions/" + session + "/writers:acquire"))
                .timeout(Duration.ofSeconds(10)).header("Content-Type", "application/json")
                .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Managed-Writer-Token", grant)
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(Map.of(
                        "workspaceId", workspace, "writerId", owner.bootId(), "leaseMillis", 60_000)))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(stale.statusCode()).as(stale.body()).isEqualTo(403);
        assertThat(json.readTree(stale.body()).at("/error/code").asText()).isEqualTo("writer_credential_invalid");
        String next = latencyTurn(session, "G0_GATE_AFTER_WAKE");
        awaitCompleted(session, next);
        assertThat(terminalEvents(session, next)).containsExactly("turn.completed");
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: B is stopped while a request for the Session it is loading by claim waits for that load. Delivery
     * does not prove dispatch: the request is neither run nor answered, its caller sees an unknown outcome, and A
     * completes the Turn once (design §14). Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(420)
    void gateLeavesARequestDeliveredDuringAStoppedClaimLoadUnansweredOnMySql() throws Exception {
        bootPullOnly();
        var placements = spring.getBean(HarnessPlacementStore.class);
        String session = latencySession("gate-stop-load");
        awaitCompleted(session, latencyTurn(session, "G0_GATE_STOP_FIRST"));
        // B releases the idle Session after its 60-second idle timeout, so the next Turn's claim loads it.
        await().atMost(Duration.ofSeconds(120)).until(() -> "RELEASED".equals(placements.get(tenant, session).state()));
        long released = placements.get(tenant, session).epoch();
        heldAcquireOf = session;
        String marker = "G0_GATE_STOP_NEXT";
        String turn = latencyTurn(session, marker);
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(acquireReached.getCount()).isZero();
            assertThat(deliveredDuringLoad.get()).isNotNull();
        });
        JsonNode delivered = deliveredDuringLoad.get();
        // Force-stop B mid-load before releasing /writers:acquire so the delivered request stays unanswered.
        successorStopped = true;
        long stopped = System.nanoTime();
        poolSuccessor.destroyForcibly();
        assertThat(poolSuccessor.waitFor(10, TimeUnit.SECONDS)).isTrue();
        acquireReleased.countDown();
        recoveryClaimsByA = true;
        awaitCompleted(session, turn);
        var item = jdbc.queryForMap("SELECT path, state, delivered_at, reply_status FROM ma_harness_request"
                + " WHERE tenant_id = ? AND request_id = ?", tenant, delivered.path("requestId").asText());
        System.out.println("P5_6_STOPPED_LOAD " + json.writeValueAsString(Map.of("request", item,
                "stopToCompletedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - stopped),
                "acquires", storeAcquires.get(session))));
        assertThat(item).containsEntry("state", "EXPIRED").containsEntry("reply_status", null);
        assertThat(item.get("delivered_at")).isNotNull();
        assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
        // A model call that starts the Turn carries its prompt as the latest fixture prompt and no tool result yet.
        assertThat(modelRequests).as("model calls that start the Turn").filteredOn(body -> {
            boolean starts = false;
            for (JsonNode message : body.path("messages")) {
                String content = message.path("content").toString();
                if ("user".equals(message.path("role").asText()) && content.contains("G0_")) {
                    starts = content.contains(marker);
                } else if ("tool".equals(message.path("role").asText())) {
                    starts = false;
                }
            }
            return starts;
        }).hasSize(1);
        var successor = placements.get(tenant, session);
        assertThat(successor.instanceId()).isEqualTo("pool-a");
        assertThat(successor.epoch()).isGreaterThan(released + 1);
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: right after startup with zero Push members, both Java replicas expose Session options from the
     * negotiated poller contract before any Session exists, and creating a bound Session with an initial model
     * selection runs its first Turn on the chosen model. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateReadsSessionOptionsAndCreatesAModelSelectedSessionAfterStartupOnMySql() throws Exception {
        pullModelCatalog = true;
        bootPullOnly();
        int replicaPort = pullReplica.getWebServer().getPort();
        for (int targetPort : List.of(port, replicaPort)) {
            JsonNode options = request(targetPort, "POST", "/api/agent/web-shell/v1/session-options/query",
                    Map.of("agentId", "qwen-code"), null, "actor", 200);
            assertThat(options.path("modelSelectionSupported").asBoolean()).isTrue();
            assertThat(options.path("inputAttachments").asBoolean()).isTrue();
            assertThat(options.path("skillsSupported").asBoolean()).isTrue();
            assertThat(options.path("availableApprovalModes")).isNotEmpty();
        }
        JsonNode created = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "idempotencyKey", "gate-model-select",
                "agentId", "qwen-code",
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child"),
                "modelId", "g0-selected",
                "input", List.of(Map.of("type", "input_text", "text", "G0_GATE_MODEL_SELECT"))),
                "gate-model-select", "actor", 202);
        String session = created.path("sessionId").asText();
        String turn = created.path("turnId").asText();
        awaitCompleted(session, turn);
        assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
        var placement = spring.getBean(HarnessPlacementStore.class).get(tenant, session);
        assertThat(placement.instanceId()).isEqualTo("pool-b");
        assertThat(placement.epoch()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT CAST(model_id AS CHAR) FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .isEqualTo("g0-selected");
        for (int targetPort : List.of(port, replicaPort)) {
            JsonNode models = request(targetPort, "POST", "/api/agent/web-shell/v1/session-models/query",
                    Map.of("sessionId", session), null, "actor", 200);
            assertThat(models.path("supported").asBoolean()).isTrue();
            assertThat(models.path("modelSelection").path("modelId").asText()).isEqualTo("g0-selected");
        }
        assertThat(modelRequests).anyMatch(body -> "g0-selected".equals(body.path("model").asText()));
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: closing a released bound Session recovers a lost lifecycle claim reply through re-offer on the next
     * poll and the closed Session then archives cleanly; when a delete operation's claim lapses before its load lands,
     * the stale operation claim is fenced with {@code workspace_lifecycle_claim_fenced}, a successor claims the next
     * epoch under the renewed operation claim to complete delete, and replaying the withheld stale lifecycle load is
     * refused. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateArchivesAReleasedSessionWithLostClaimReplyAndLapsedOperationClaimOnMySql() throws Exception {
        shellLifecycleV2 = true;
        bootPullOnly();
        var placements = spring.getBean(HarnessPlacementStore.class);
        Map<String, String> sessions = new LinkedHashMap<>();
        for (String kind : List.of("CLOSE_ARCHIVE", "DELETE_LAPSED")) {
            String session = latencySession("gate-" + kind);
            awaitCompleted(session, latencyTurn(session, "G0_GATE_" + kind));
            sessions.put(kind, session);
        }
        await().atMost(Duration.ofSeconds(120)).until(() -> sessions.values().stream()
                .allMatch(session -> "RELEASED".equals(placements.get(tenant, session).state())));

        // Part 1: close a released Session when B's lifecycle claim reply is dropped and re-offered, then archive it.
        String archived = sessions.get("CLOSE_ARCHIVE");
        long releasedArchive = placements.get(tenant, archived).epoch();
        firstPullClaim.set(null);
        reofferedPullClaim.set(null);
        dropPullClaim = true;
        String archiveRoute = "/v1/agents/sessions/" + archived;
        String closeOp = request("POST", archiveRoute + "/close", null,
                "gate-close-reoffer", "actor", 202).path("id").asText();
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request("GET", archiveRoute + "/operations/" + closeOp, null, null, "actor", 200)
                    .path("status").asText()).isEqualTo("completed");
        });
        dropPullClaim = false;
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, archived)).isEqualTo("CLOSED");
        long closedEpoch = placements.get(tenant, archived).epoch();
        assertThat(closedEpoch).isEqualTo(releasedArchive + 1);
        JsonNode lifecycleClaim = firstPullClaim.get();
        assertThat(lifecycleClaim).isNotNull();
        assertThat(lifecycleClaim.path("sessionId").asText()).isEqualTo(archived);
        assertThat(lifecycleClaim.path("load").isNull()).isTrue();
        assertThat(reofferedPullClaim.get()).as("a later poll re-offered the lost lifecycle claim").isNotNull();
        assertThat(reofferedPullClaim.get().path("placementEpoch")).isEqualTo(lifecycleClaim.path("placementEpoch"));
        assertThat(reofferedPullClaim.get().path("reservedUntil")).isEqualTo(lifecycleClaim.path("reservedUntil"));
        assertThat(reofferedPullClaim.get().path("load").isNull()).isTrue();

        JsonNode archiveOp = request("POST", archiveRoute + "/archive", null,
                "gate-archive-closed", "actor", 202);
        assertThat(archiveOp.path("status").asText()).isEqualTo("completed");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, archived)).isEqualTo("ARCHIVED");
        assertThat(placements.get(tenant, archived).epoch()).isEqualTo(closedEpoch);

        // Part 2: withhold B's lifecycle load on delete, lapse the operation's claim, verify fencing, and let A finish.
        String lapsed = sessions.get("DELETE_LAPSED");
        long releasedLapsed = placements.get(tenant, lapsed).epoch();
        int acquiresBeforeLapsed = storeAcquires.getOrDefault(lapsed, List.of()).size();
        withholdLifecycleLoadOf = lapsed;
        String lapsedRoute = "/v1/agents/sessions/" + lapsed;
        String lapsedOp = request("DELETE", lapsedRoute, null,
                "gate-delete-lapsed", "actor", 202).path("id").asText();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(withheldLifecycleLoad.get()).isNotNull();
        });
        var opRow = jdbc.queryForMap("SELECT claim_generation, claim_owner, lifecycle_protocol_version"
                + " FROM ma_operation WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                tenant, lapsed, lapsedOp);
        long gen1 = ((Number) opRow.get("claim_generation")).longValue();
        String owner1 = (String) opRow.get("claim_owner");
        int protocolVersion = ((Number) opRow.get("lifecycle_protocol_version")).intValue();
        assertThat(jdbc.update("UPDATE ma_operation SET claim_until = 1, claim_owner = 'departed-coordinator'"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ? AND claim_generation = ?",
                tenant, lapsed, lapsedOp, gen1)).isEqualTo(1);
        assertThatThrownBy(() -> placements.claimForLifecycle(placements.get(tenant, lapsed),
                new HarnessPlacementStore.LifecycleClaim(lapsedOp, "DELETE", gen1, owner1, protocolVersion),
                "pool-a", "boot-stale"))
                .isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo("workspace_lifecycle_claim_fenced");

        await().atMost(Duration.ofSeconds(120)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(request("GET", lapsedRoute + "/operations/" + lapsedOp, null, null, "actor", 200)
                    .path("status").asText()).isEqualTo("completed");
        });
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, lapsed)).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject("SELECT claim_generation FROM ma_operation"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                Long.class, tenant, lapsed, lapsedOp)).isGreaterThan(gen1);
        var successor = placements.get(tenant, lapsed);
        assertThat(successor.instanceId()).isEqualTo("pool-a");
        assertThat(successor.epoch()).isGreaterThanOrEqualTo(releasedLapsed + 2);

        JsonNode staleLoad = withheldLifecycleLoad.get();
        assertThat(staleLoad.path("sessionId").asText()).isEqualTo(lapsed);
        var refused = sendDirectToSuccessor(staleLoad);
        List<String> afterLapsedAcquires = storeAcquires.getOrDefault(lapsed, List.of());
        List<String> lifecycleAcquires = afterLapsedAcquires.subList(acquiresBeforeLapsed, afterLapsedAcquires.size());
        System.out.println("P5_6_LAPSED_LIFECYCLE status=" + refused.statusCode() + " acquires="
                + lifecycleAcquires + " body=" + StringUtils.abbreviate(refused.body(), 400));
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(400);
        assertThat(lifecycleAcquires).filteredOn(acquire -> acquire.endsWith(" 200"))
                .containsExactly(successor.bootId() + " 200");
        assertThat(lifecycleAcquires).anyMatch(acquire -> acquire.endsWith(" 403") || acquire.endsWith(" 409"));
        assertOnlyPolled();
    }

    /**
     * P5.6 gate: a side query's holder releases the Session mid-query (via idle suspension). Status probes fail at
     * enqueue without interrupting the query, and the holder still writes the completed result through its claim while
     * the Session remains released. Run with -Dqwen.p5.gate=true.
     */
    @Test
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(300)
    void gateCompletesASideQueryWhenItsHolderReleasesTheSessionMidQueryOnMySql() throws Exception {
        pullChannelExtras = true;
        bootPullOnly();
        // Route this Session to A, whose 3-second idle timeout releases it while the side query's model call is held.
        latencyPollsBlocked = true;
        await().atMost(Duration.ofSeconds(30)).until(() -> successorPollsInFlight.get() == 0);
        recoveryClaimsByA = true;
        var placements = spring.getBean(HarnessPlacementStore.class);
        Map<String, Object> modelConfig = Map.of(
                "protocol", "openai",
                "model", "g0-fixture",
                "base_url", "http://127.0.0.1:" + model.getAddress().getPort() + "/v1",
                "api_key", "fake-local-key");
        String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child"),
                "model_config", modelConfig), "gate-sq-release-session", "actor", 202).path("id").asText();
        awaitCompleted(session, request("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_GATE_SQ_RELEASE"))),
                "gate-sq-release-turn", "actor", 202).path("turn_id").asText());
        assertThat(placements.get(tenant, session).instanceId()).isEqualTo("pool-a");
        // Wait for A's 3-second idle release first so the side query triggers a fresh claim load on A, eliminating
        // any race between prepareSideQuery and A's idle release before submit enqueues.
        await().atMost(Duration.ofSeconds(30)).until(() -> "RELEASED".equals(placements.get(tenant, session).state()));
        long firstReleased = placements.get(tenant, session).epoch();

        CountDownLatch releaseModel = new CountDownLatch(1);
        holdSideQuery = releaseModel;
        try {
            String queryId = request("POST", "/v1/agents/sessions/" + session + "/side-queries",
                    Map.of("kind", "btw", "question", "P56 holder release mid-query"),
                    "gate-sq-release-query", "actor", 200).path("query_id").asText();
            assertThat(queryId).isNotBlank();
            await().atMost(Duration.ofSeconds(90)).failFast(() -> {
                String status = request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                        null, null, "actor", 200).path("status").asText();
                return "failed".equals(status) || "interrupted".equals(status);
            }).until(() -> sideQueryReached.getCount() == 0);

            // A idle-suspends and releases the newly claimed epoch while the side query is still waiting on the model.
            await().atMost(Duration.ofSeconds(45)).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                var current = placements.get(tenant, session);
                assertThat(current.instanceId()).isEqualTo("pool-a");
                assertThat(current.state()).isEqualTo("RELEASED");
                assertThat(current.epoch()).isGreaterThan(firstReleased);
            });
            long releasedEpoch = placements.get(tenant, session).epoch();

            // Let at least two 1-second reconcile status probes run against the released placement.
            TimeUnit.MILLISECONDS.sleep(2_500);
            assertThat(request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                    null, null, "actor", 200).path("status").asText()).isEqualTo("running");

            releaseModel.countDown();
            await().atMost(Duration.ofSeconds(60)).failFast(() -> {
                String status = request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                        null, null, "actor", 200).path("status").asText();
                return "failed".equals(status) || "interrupted".equals(status);
            }).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                JsonNode query = request("GET", "/v1/agents/sessions/" + session + "/side-queries/" + queryId,
                        null, null, "actor", 200);
                assertThat(query.path("status").asText()).isEqualTo("completed");
                assertThat(query.path("text").asText()).isEqualTo("P53_SIDE_QUERY_ANSWER");
            });
            var after = placements.get(tenant, session);
            assertThat(after.state()).isEqualTo("RELEASED");
            assertThat(after.epoch()).isEqualTo(releasedEpoch);
        } finally {
            releaseModel.countDown();
        }
        assertOnlyPolled();
    }

    private record PullReply(int statusCode, String body) {
    }

    private PullReply sendDirectToSuccessor(JsonNode item) throws Exception {
        String requestId = "replay-" + UUID.randomUUID();
        ObjectNode injected = (ObjectNode) item.deepCopy();
        injected.put("requestId", requestId);
        var future = new java.util.concurrent.CompletableFuture<PullReply>();
        injectedSuccessorReplies.put(requestId, future);
        injectedSuccessorRequests.add(injected);
        return future.get(30, TimeUnit.SECONDS);
    }

    private void awaitCompleted(String session, String turn) {
        await().atMost(Duration.ofSeconds(180)).failFast(() -> "FAILED".equals(turnStatus(session, turn)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
                });
    }

    /** Java has no address for either Harness, so no direct call and no private event stream reached them. */
    private void assertOnlyPolled() {
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * Pull-only latency baseline: held Sessions and new Sessions placed by claims. Prints one P3_LATENCY line per
     * mode; opt in with -Dqwen.p3.measure=true.
     */
    @ParameterizedTest
    @ValueSource(strings = {"pull", "first-placement"})
    @EnabledIfSystemProperty(named = "qwen.p3.measure", matches = "true")
    @Timeout(900)
    void measuresTurnAndSignalLatencyUnderTheSameLoadOnMySql(String mode) throws Exception {
        latency = true;
        approvals = true;
        boolean newSessions = "first-placement".equals(mode);
        pullQuestion = true;
        alternateSuccessorPolls = true;
        boot();
        register("workspace-0", "storage-0");
        int replicaPort = pullReplica.getWebServer().getPort();
        // Either replica may dispatch a first Turn, so both must have seen B with a free slot.
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(successorPollTargets).containsExactlyInAnyOrder(port, replicaPort);
        });
        int concurrency = 4;
        int rounds = 10;
        var samples = new ConcurrentHashMap<String, List<Long>>();
        var sessions = new ArrayList<String>();
        for (int index = 0; index < (newSessions ? 0 : concurrency); index++) {
            sessions.add(latencySession("s" + index));
        }
        var streams = new ArrayList<LatencyEvents>();
        try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
            // Writes go to the Java whose embedded Runtime Broker both Harnesses use; events are read from the other.
            for (String session : sessions) {
                streams.add(new LatencyEvents(replicaPort, session));
            }
            // A failed operation is counted with its cause, and its Session takes no further part.
            var errors = new CopyOnWriteArrayList<String>();
            var setup = new ArrayList<Future<?>>();
            for (int index = 0; index < sessions.size(); index++) {
                String session = sessions.get(index);
                LatencyEvents events = streams.get(index);
                String name = "s" + index;
                setup.add(workers.submit(() -> {
                    try {
                        latencyText(events, session, "P3_TEXT_" + session.substring(0, 8), null);
                        return true;
                    } catch (Exception | AssertionError failure) {
                        errors.add(name + " setup: " + summary(failure));
                        return false;
                    }
                }));
            }
            var ready = new ArrayList<Integer>();
            for (int index = 0; index < setup.size(); index++) {
                if (Boolean.TRUE.equals(setup.get(index).get(180, TimeUnit.SECONDS))) {
                    ready.add(index);
                }
            }
            for (int index : ready) {
                assertThat(spring.getBean(HarnessPlacementStore.class).get(tenant, sessions.get(index)).instanceId())
                        .isEqualTo("pool-b");
            }
            long questions = mysqlCounter("Questions");
            long lockWaits = mysqlCounter("Innodb_row_lock_waits");
            long lockMillis = mysqlCounter("Innodb_row_lock_time");
            long started = System.nanoTime();
            var load = new ArrayList<Future<?>>();
            for (int index : ready) {
                String session = sessions.get(index);
                LatencyEvents events = streams.get(index);
                String name = "s" + index;
                load.add(workers.submit(() -> {
                    for (int round = 0; round < rounds; round++) {
                        try {
                            latencyRound(events, session, "_" + name + "r" + round, samples);
                        } catch (Exception | AssertionError failure) {
                            errors.add(name + " round " + round + ": " + summary(failure));
                            return null;
                        }
                    }
                    return null;
                }));
            }
            for (Future<?> session : load) {
                session.get(600, TimeUnit.SECONDS);
            }
            if (newSessions) {
                for (int wave = 0; wave < rounds; wave++) {
                    var created = new ArrayList<Future<?>>();
                    for (int index = 0; index < concurrency; index++) {
                        String name = "n" + wave + "x" + index;
                        created.add(workers.submit(() -> {
                            try {
                                String session = latencySession(name);
                                try (var events = new LatencyEvents(replicaPort, session)) {
                                    long accepted = latencyText(events, session, "P3_TEXT_" + name, samples);
                                    assertThat(latencyClaims).as("claim of %s: %s", session, jdbc.queryForMap(
                                            "SELECT harness_instance_id, harness_placement_epoch, is_harness_pull_held,"
                                                    + " harness_claim_requested_at FROM ma_session WHERE session_id = ?",
                                            session)).containsKey(session);
                                    assertThat(latencyAcquires).containsKey(session);
                                    sample(samples, "demandToClaim", accepted, latencyClaims.get(session));
                                    sample(samples, "claimToAcquire", latencyClaims.get(session),
                                            latencyAcquires.get(session));
                                }
                            } catch (Exception | AssertionError failure) {
                                errors.add(name + ": " + summary(failure));
                            }
                            return null;
                        }));
                    }
                    for (Future<?> session : created) {
                        session.get(180, TimeUnit.SECONDS);
                    }
                }
            }
            double seconds = (System.nanoTime() - started) / 1_000_000_000.0;
            long queries = mysqlCounter("Questions") - questions;
            long waits = mysqlCounter("Innodb_row_lock_waits") - lockWaits;
            long waitMillis = mysqlCounter("Innodb_row_lock_time") - lockMillis;
            var metrics = new LinkedHashMap<String, Object>();
            metrics.put("mode", mode);
            metrics.put("concurrency", concurrency);
            metrics.put("measuredSeconds", seconds);
            metrics.put("mysqlQueriesPerSecond", queries / seconds);
            metrics.put("rowLockWaits", waits);
            metrics.put("rowLockWaitMillis", waitMillis);
            metrics.put("errors", List.copyOf(errors));
            for (var signal : new java.util.TreeMap<>(samples).entrySet()) {
                var sorted = signal.getValue().stream().sorted().toList();
                metrics.put(signal.getKey(), Map.of("samples", sorted.size(),
                        "p50Millis", sorted.get((int) Math.ceil(sorted.size() * .50) - 1),
                        "p95Millis", sorted.get((int) Math.ceil(sorted.size() * .95) - 1),
                        "samplesMillis", sorted));
            }
            System.out.println("P3_LATENCY " + json.writeValueAsString(metrics));
            if ("pull".equals(mode) && !ready.isEmpty()) {
                int index = ready.getFirst();
                var stall = new ConcurrentHashMap<String, List<Long>>();
                try {
                    stallRecovery(streams.get(index), sessions.get(index), stall);
                } catch (Exception | AssertionError failure) {
                    errors.add("stall: " + summary(failure));
                }
                System.out.println("P3_STALL " + json.writeValueAsString(stall));
                samples.putAll(stall);
            }
            assertThat(modelFailure.get()).isNull();
            assertThat(errors).as("failed operations").isEmpty();
            var signals = new ArrayList<String>();
            if (!newSessions) {
                signals.addAll(List.of("turnStart", "firstTextHeld", "cancel", "approval", "message"));
            } else {
                signals.addAll(List.of("turnStartNew", "firstTextNew", "demandToClaim", "claimToAcquire"));
            }
            for (String signal : signals) {
                assertThat(samples.get(signal)).as(signal).hasSizeGreaterThanOrEqualTo(concurrency * rounds);
            }
            if ("pull".equals(mode)) {
                assertThat(samples.get("stallToTakeoverEligible")).hasSize(1);
                assertThat(samples.get("stallToServed")).hasSize(1);
            }
        } finally {
            for (LatencyEvents events : streams) {
                events.close();
            }
        }
    }

    private String latencySession(String key) throws Exception {
        return request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "p3-session-" + key, "actor", 202).path("id").asText();
    }

    private String latencyTurn(String session, String marker) throws Exception {
        return request("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text", marker))),
                marker, "actor", 202).path("turn_id").asText();
    }

    private JsonNode latencyAction(String route, String turn) throws Exception {
        try {
            return await().atMost(Duration.ofSeconds(60)).pollInterval(Duration.ofMillis(20)).until(() -> {
                assertThat(modelFailure.get()).isNull();
                for (JsonNode action : request("GET", route + "/actions", null, null, "actor", 200).path("data")) {
                    if (turn.equals(action.path("turn_id").asText())) {
                        return action;
                    }
                }
                return null;
            }, Objects::nonNull);
        } catch (org.awaitility.core.ConditionTimeoutException timeout) {
            throw new AssertionError("No Action for " + turn + " (" + jdbc.queryForObject(
                    "SELECT status FROM ma_turn WHERE turn_id = ?", String.class, turn) + "): "
                    + request("GET", route + "/actions", null, null, "actor", 200), timeout);
        }
    }

    /** Turn start and first text; a null sink only waits for the Turn to settle. Returns when it was accepted. */
    private long latencyText(LatencyEvents events, String session, String marker,
            Map<String, List<Long>> samples) throws Exception {
        long sent = System.nanoTime();
        String turn = latencyTurn(session, marker);
        long accepted = System.nanoTime();
        long start = events.arrival(sent, event -> isEvent(event, turn, "turn.started"));
        long text = events.arrival(sent, event -> isEvent(event, turn, "item.output_text.delta"));
        events.arrival(sent, event -> turn.equals(event.path("turn_id").asText()) && event.path("terminal").asBoolean());
        if (samples != null) {
            boolean fresh = marker.startsWith("P3_TEXT_n");
            sample(samples, fresh ? "turnStartNew" : "turnStart", accepted, start);
            sample(samples, fresh ? "firstTextNew" : "firstTextHeld", accepted, text);
        }
        return accepted;
    }

    /**
     * One sample of stall recovery: B stays alive but its polls stop reaching Java. Its writer leases lapse once it
     * stops renewing them, and A claims the Session as a successor poller.
     */
    private void stallRecovery(LatencyEvents events, String session, Map<String, List<Long>> samples)
            throws Exception {
        var placements = spring.getBean(HarnessPlacementStore.class);
        latencyPollsBlocked = true;
        await().atMost(Duration.ofSeconds(180)).pollInterval(Duration.ofMillis(100))
                .until(() -> !placements.holder(tenant, session).live());
        long eligible = System.nanoTime();
        long stalled = latencyLastPoll;
        sample(samples, "stallToTakeoverEligible", stalled, eligible);
        recoveryClaimsByA = true;
        long sent = System.nanoTime();
        String turn = latencyTurn(session, "P3_TEXT_stall");
        sample(samples, "stallToServed", stalled,
                events.arrival(sent, event -> isEvent(event, turn, "item.output_text.delta")));
        assertThat(placements.get(tenant, session).instanceId()).isEqualTo("pool-a");
    }

    /**
     * Pull-only recovery after the pull holder stalls or drains. Run with -Dqwen.p5.recovery=true.
     */
    @ParameterizedTest
    @ValueSource(strings = {"stalled", "drained"})
    @EnabledIfSystemProperty(named = "qwen.p5.recovery", matches = "true")
    @Timeout(900)
    void recordsWhereRecoveryStopsAfterThePullHolderStallsOrDrainsOnMySql(String mode)
            throws Exception {
        recoverAfterThePullHolderStops(mode);
    }

    /** P5.6 gate: pull-only successor recovery after the pull holder stalls or drains. Run with -Dqwen.p5.gate=true. */
    @ParameterizedTest
    @ValueSource(strings = {"stalled", "drained"})
    @EnabledIfSystemProperty(named = "qwen.p5.gate", matches = "true")
    @Timeout(900)
    void gateServesTheNextTurnThroughASuccessorAfterThePullHolderStallsOrDrainsOnMySql(String mode)
            throws Exception {
        recoverAfterThePullHolderStops(mode);
    }

    private void recoverAfterThePullHolderStops(String mode) throws Exception {
        String arm = mode + "/pull-only";
        alternateSuccessorPolls = true;
        latency = true;
        approvals = true;
        pullQuestion = true;
        // Both Java instances dispatch Turns, and only a durable local Runtime can be prepared by the Broker that
        // did not launch it; without it the other Broker's reconciliation stays UNKNOWN until its deadline.
        durableClose = true;
        boot();
        register("workspace-0", "storage-0");
        // Either replica may dispatch the first Turn, so both must have seen B with a free slot.
        int replicaPort = pullReplica.getWebServer().getPort();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(successorPollTargets).containsExactlyInAnyOrder(port, replicaPort);
        });
        var placements = spring.getBean(HarnessPlacementStore.class);
        var timings = new ConcurrentHashMap<String, List<Long>>();
        String session = latencySession("p5");
        try (var events = new LatencyEvents(pullReplica.getWebServer().getPort(), session)) {
            latencyRound(events, session, "_p5", timings);
            assertThat(placements.get(tenant, session).instanceId()).isEqualTo("pool-b");
            String holder = placements.get(tenant, session).bootId();
            recoveryCheckpoint(arm, "held", session, null);
            if ("stalled".equals(mode)) {
                latencyPollsBlocked = true;
                await().atMost(Duration.ofSeconds(240)).pollInterval(Duration.ofMillis(200))
                        .until(() -> !placements.holder(tenant, session).live());
            } else {
                successorStopped = true;
                poolSuccessor.destroy();
                await().atMost(Duration.ofSeconds(240)).pollInterval(Duration.ofMillis(200))
                        .until(() -> "RELEASED".equals(placements.get(tenant, session).state()));
                assertThat(poolSuccessor.waitFor(60, TimeUnit.SECONDS)).isTrue();
                assertThat(poolSuccessor.exitValue()).isZero();
            }
            recoveryCheckpoint(arm, "stopped", session, null);
            recoveryClaimsByA = true;

            String turn = latencyTurn(session, "P3_TEXT_p5next");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(240);
            long next = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            while (!Set.of("COMPLETED", "FAILED", "CANCELLED").contains(turnStatus(session, turn))
                    && System.nanoTime() < deadline) {
                if (System.nanoTime() >= next) {
                    recoveryCheckpoint(arm, "waiting", session, turn);
                    next += TimeUnit.SECONDS.toNanos(30);
                }
                Thread.sleep(500);
            }
            recoveryCheckpoint(arm, "ended", session, turn);

            assertThat(latestCommits).as("B's last successful journal commit").containsKey(holder);
            var late = http.send(latestCommits.get(holder), HttpResponse.BodyHandlers.ofString());
            System.out.println("P5_RECOVERY " + json.writeValueAsString(Map.of("arm", arm, "checkpoint", "lateWriter",
                    "status", late.statusCode(), "body", StringUtils.abbreviate(late.body(), 400),
                    "workload", timings)));
            assertThat(late.statusCode()).as("B's late commit: %s", late.body()).isGreaterThanOrEqualTo(400);
            assertThat(events.received.stream().filter(entry -> turn.equals(entry.getValue().path("turn_id").asText())
                    && entry.getValue().path("terminal").asBoolean())).as("terminal events of the next Turn").hasSizeLessThanOrEqualTo(1);
            // A claims the Session as a poller and serves the next Turn.
            assertThat(turnStatus(session, turn)).isEqualTo("COMPLETED");
            assertThat(terminalEvents(session, turn)).containsExactly("turn.completed");
            assertThat(placements.get(tenant, session).instanceId()).isEqualTo("pool-a");
            assertThat(late.statusCode()).isEqualTo(403);
            assertThat(json.readTree(late.body()).at("/error/code").asText()).isEqualTo("writer_credential_invalid");
        }
    }

    /** One line of P5.0's record: what each side holds for the Session, and the next Turn's progress. */
    private void recoveryCheckpoint(String arm, String checkpoint, String session, String turn) throws Exception {
        var record = new LinkedHashMap<String, Object>();
        record.put("arm", arm);
        record.put("checkpoint", checkpoint);
        record.put("at", jdbc.queryForObject("SELECT "
                + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW, Long.class));
        record.put("placement", jdbc.queryForMap("SELECT harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch, harness_placement_state, is_harness_pull_held, harness_claim_requested_at,"
                + " harness_claim_reserved_until FROM ma_session WHERE tenant_id = ? AND session_id = ?", tenant, session));
        record.put("writer", jdbc.queryForList("SELECT state, writer_id, writer_generation, writer_lease_until,"
                + " activation_phase, activation_epoch, journal_revision FROM ma_session_head WHERE tenant_id = ?"
                + " AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'", tenant, session));
        record.put("runtimeSessions", jdbc.queryForList("SELECT runtime_session_id, binding_id, runtime_generation,"
                + " session_state, turn_kind, last_active_at FROM ma_runtime_session WHERE tenant_id = ?"
                + " AND harness_session_id = ?", tenant, session));
        record.put("bindings", jdbc.queryForList("SELECT binding_id, runtime_generation, binding_state,"
                + " is_drain_requested, operation_owner, operation_lease_until, operation_generation, runtime_instance_id,"
                + " runtime_lease_id, runtime_epoch, attestation_generation, record_version, last_health_at,"
                + " last_reconciled_at, last_active_at FROM ma_runtime_binding WHERE binding_id IN (SELECT binding_id"
                + " FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?)", tenant, session));
        // Which Java instance's dispatcher holds the next Turn, and so whose embedded Broker warms its Runtime.
        record.put("dispatchers", Map.of(
                "primary", ReflectionTestUtils.getField(spring.getBean(HarnessCoordinator.class), "owner"),
                "replica", ReflectionTestUtils.getField(pullReplica.getBean(HarnessCoordinator.class), "owner")));
        record.put("harnesses", Map.of("pool-a", harnessInstance("pool-a"), "pool-b", harnessInstance("pool-b")));
        if (turn != null) {
            record.put("turn", jdbc.queryForMap("SELECT status, error_code, error_message, dispatch_owner,"
                    + " dispatch_lease_until, retry_count, consecutive_failures, gmt_create, completed_at FROM ma_turn"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", tenant, session, turn));
            record.put("events", jdbc.queryForList("SELECT event_type, gmt_create,"
                    + " CASE WHEN event_type LIKE 'environment.%' OR event_type = 'turn.failed' THEN data_json END AS data"
                    + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ? AND turn_id = ? ORDER BY sequence_id",
                    tenant, session, turn));
        }
        System.out.println("P5_RECOVERY " + json.writeValueAsString(record));
    }

    private Object harnessInstance(String instanceId) {
        JsonNode health = HostedGateTestSupport.readHarnessHealth(harnessHealthFile(instanceId));
        return health != null ? health : "unavailable";
    }

    private void latencyRound(LatencyEvents events, String session, String suffix,
            Map<String, List<Long>> samples) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        latencyText(events, session, "P3_TEXT" + suffix, samples);

        String cancel = "P3_CANCEL" + suffix;
        String cancelled = latencyTurn(session, cancel);
        assertThat(latencyCalls.computeIfAbsent(cancel, key -> new CountDownLatch(1)).await(60, TimeUnit.SECONDS)).isTrue();
        long sent = System.nanoTime();
        request("POST", route + "/events", Map.of("type", "agent.session.cancel", "turn_id", cancelled),
                cancel + "-cancel", "actor", 202);
        long accepted = System.nanoTime();
        sample(samples, "cancel", accepted, events.arrival(sent, event -> isEvent(event, cancelled, "turn.cancelled")));
        latencyHolds.computeIfAbsent(cancel, key -> new CountDownLatch(1)).countDown();

        String approve = "P3_APPROVE" + suffix;
        String approved = latencyTurn(session, approve);
        JsonNode action = latencyAction(route, approved);
        sent = System.nanoTime();
        request("POST", route + "/actions/" + action.path("id").asText() + "/responses", Map.of(
                "kind", "permission", "option_id", "allow", "input_revision", action.path("input_revision").asLong(),
                "policy_revision", action.path("policy_revision").asText()), approve + "-decision", "actor", 202);
        accepted = System.nanoTime();
        sample(samples, "approval", accepted, events.arrival(sent, event -> isEvent(event, approved, "item.tool_call.updated")));
        events.arrival(sent, event -> isEvent(event, approved, "turn.completed"));

        // The Harness reads a queued message between two model calls of the running Turn.
        String message = "P3_MESSAGE" + suffix;
        String messaged = latencyTurn(session, message);
        assertThat(latencyCalls.computeIfAbsent(message, key -> new CountDownLatch(1)).await(60, TimeUnit.SECONDS)).isTrue();
        String text = "P3_MSG" + suffix;
        sent = System.nanoTime();
        request("POST", route + "/user-messages", Map.of("action", "submit",
                "input", List.of(Map.of("type", "input_text", "text", text))), text, "actor", 200);
        accepted = System.nanoTime();
        latencyHolds.computeIfAbsent(message, key -> new CountDownLatch(1)).countDown();
        sample(samples, "message", accepted, events.arrival(sent, event -> "item.input.added".equals(event.path("type").asText())
                && event.toString().contains(text)));
        events.arrival(sent, event -> isEvent(event, messaged, "turn.completed"));
    }

    private static String summary(Throwable failure) {
        String at = java.util.Arrays.stream(failure.getStackTrace())
                .filter(frame -> frame.getClassName().startsWith(HostedPublicWorkspaceIT.class.getName()))
                .findFirst().map(frame -> " at " + frame.getMethodName() + ":" + frame.getLineNumber()).orElse("");
        return StringUtils.abbreviate(String.valueOf(failure).replaceAll("\\s+", " "), 400) + at;
    }

    private static boolean isEvent(JsonNode event, String turn, String type) {
        return turn.equals(event.path("turn_id").asText()) && type.equals(event.path("type").asText());
    }

    private static void sample(Map<String, List<Long>> samples, String signal, long from, long to) {
        samples.computeIfAbsent(signal, key -> new CopyOnWriteArrayList<>()).add(Math.max(0, to - from) / 1_000_000);
    }

    private long mysqlCounter(String name) {
        return jdbc.queryForObject("SHOW GLOBAL STATUS LIKE '" + name + "'", (row, index) -> row.getLong(2));
    }

    /** One Session's public events, each stamped when this test received it. */
    private final class LatencyEvents implements AutoCloseable {
        private final List<Map.Entry<Long, JsonNode>> received = new CopyOnWriteArrayList<>();
        private final Thread reader;
        private volatile java.util.stream.Stream<String> lines;
        private volatile boolean closed;

        private LatencyEvents(int replica, String session) {
            URI route = URI.create("http://127.0.0.1:" + replica + "/v1/agents/sessions/" + session + "/events");
            reader = Thread.ofVirtual().start(() -> {
                long cursor = 0;
                while (!closed) {
                    try {
                        var response = http.send(HttpRequest.newBuilder(route).header("Accept", "text/event-stream")
                                .header("X-Qwen-Tenant-Id", tenant).header("X-G0-Fixture-Actor", "actor")
                                .header("Last-Event-ID", Long.toString(cursor)).build(), HttpResponse.BodyHandlers.ofLines());
                        lines = response.body();
                        for (String line : (Iterable<String>) lines::iterator) {
                            if (line.startsWith("data:")) {
                                JsonNode event = json.readTree(line.substring(5));
                                received.add(Map.entry(System.nanoTime(), event));
                                cursor = event.path("sequence").asLong();
                            }
                        }
                    } catch (Exception failure) {
                        if (!closed) {
                            LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(50));
                        }
                    }
                }
            });
        }

        /** When the first matching event that arrived at or after {@code after} was received. */
        private long arrival(long after, Predicate<JsonNode> match) {
            try {
                return await().atMost(Duration.ofSeconds(120)).pollInterval(Duration.ofMillis(5)).until(() -> {
                    assertThat(modelFailure.get()).isNull();
                    for (var event : received) {
                        if (event.getKey() >= after && match.test(event.getValue())) {
                            return event.getKey();
                        }
                    }
                    return null;
                }, Objects::nonNull);
            } catch (org.awaitility.core.ConditionTimeoutException timeout) {
                var recent = received.stream().filter(event -> event.getKey() >= after)
                        .map(event -> event.getValue().path("type").asText() + "@" + event.getValue().path("turn_id").asText())
                        .toList();
                throw new AssertionError("No matching event; received since: " + recent, timeout);
            }
        }

        @Override
        public void close() throws InterruptedException {
            closed = true;
            var open = lines;
            if (open != null) {
                open.close();
            }
            reader.interrupt();
            reader.join(Duration.ofSeconds(5));
        }
    }

    private List<JsonNode> publicEvents(int replica, String route, long cursor, Predicate<JsonNode> stop)
            throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + replica + route))
                .timeout(Duration.ofSeconds(20)).header("Accept", "text/event-stream")
                .header("X-Qwen-Tenant-Id", tenant).header("X-G0-Fixture-Actor", "actor")
                .header("Last-Event-ID", Long.toString(cursor)).build();
        var response = http.send(request, HttpResponse.BodyHandlers.ofLines());
        try (var lines = response.body()) {
            assertThat(response.statusCode()).isEqualTo(200);
            var events = new ArrayList<JsonNode>();
            var iterator = lines.iterator();
            String id = "";
            while (iterator.hasNext()) {
                String line = iterator.next();
                if (line.startsWith("id:")) {
                    id = line.substring(3).strip();
                } else if (line.startsWith("data:")) {
                    JsonNode event = json.readTree(line.substring(5));
                    assertThat(event.path("sequence").asText()).isEqualTo(id);
                    events.add(event);
                    if (stop.test(event)) {
                        return events;
                    }
                }
            }
            throw new AssertionError("Public SSE ended before the expected event: " + events);
        }
    }

    @Test
    @Timeout(240)
    void publicChildQuestionsAllowTheSecondChildToAnswerFirst() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        publicChildren = true;
        publicChildQuestions = true;
        approvals = true;
        shell = true;
        approvals = true;
        definitionApproval = true;
        shellLifecycleV2 = true;
        Path root = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        String parent = request("POST", "/api/agent/web-shell/v1/sessions/create",
                Map.of("agentId", "qwen-code", "idempotencyKey", "parallel-questions", "input", List.of(),
                        "approvalMode", "yolo", "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "parallel-questions", "actor", 202).path("sessionId").asText();
        request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", parent, "idempotencyKey", "parallel-questions-turn",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_PUBLIC_QUESTIONS_PARENT"))),
                "parallel-questions-turn", "actor", 202);
        JsonNode page = await().atMost(Duration.ofSeconds(90)).until(() -> {
            assertThat(modelFailure.get()).isNull();
            return request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", parent, "includeChildren", true), null, "actor", 200);
        }, result -> result.path("data").size() == 2);
        List<JsonNode> pending = new ArrayList<>();
        page.path("data").forEach(action -> {
            assertThat(action.path("kind").asText()).isEqualTo("question");
            assertThat(action.path("sessionId").asText()).isNotEqualTo(parent);
            pending.add(action);
        });
        JsonNode first = pending.stream().filter(action -> action.at("/questions/0/prompt").asText().equals("Which target for A?"))
                .findFirst().orElseThrow();
        JsonNode second = pending.stream().filter(action -> action.at("/questions/0/prompt").asText().equals("Which target for B?"))
                .findFirst().orElseThrow();
        assertThat(first.path("sessionId")).isNotEqualTo(second.path("sessionId"));
        Map<String, String> originalBindings = new java.util.HashMap<>();
        Map<String, String> runtimeSessions = new java.util.HashMap<>();
        for (JsonNode action : pending) {
            String child = action.path("sessionId").asText();
            String turn = action.path("turnId").asText();
            String runtimeSession = jdbc.queryForObject(
                    "SELECT prompt_id FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                    String.class, tenant, child, turn);
            assertThat(runtimeSession).isNotBlank();
            runtimeSessions.put(child, runtimeSession);
            await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_runtime_session rs JOIN ma_runtime_binding rb ON rs.binding_id=rb.binding_id"
                            + " AND rs.runtime_generation=rb.runtime_generation WHERE rs.tenant_id=? AND rs.harness_session_id=?"
                            + " AND rs.runtime_session_id=? AND rs.session_state='READY' AND rs.execution_storage_id IS NULL"
                            + " AND rb.binding_state='READY' AND rb.provisioner_kind='local-process'",
                    Integer.class, tenant, child, runtimeSession)).isEqualTo(1));
            originalBindings.put(child, jdbc.queryForObject(
                    "SELECT binding_id FROM ma_runtime_session WHERE tenant_id=? AND harness_session_id=? AND runtime_session_id=?",
                    String.class, tenant, child, runtimeSession));
        }
        assertThat(request("POST", "/api/agent/web-shell/v1/tasks/query", Map.of("sessionId", parent), null, "actor", 200)
                .path("activeChildCount").asInt()).isEqualTo(2);
        assertThat(root.resolve("question-A.txt")).doesNotExist();
        assertThat(root.resolve("question-B.txt")).doesNotExist();
        for (JsonNode action : List.of(second, first)) {
            boolean answeringSecond = action == second;
            String label = answeringSecond ? "B" : "A";
            String child = action.path("sessionId").asText();
            String key = "question-answer-" + label;
            Map<String, Object> body = Map.of("sessionId", child, "actionId", action.path("actionId").asText(),
                    "idempotencyKey", key, "response", Map.of("kind", "question",
                            "inputRevision", action.path("inputRevision").asLong(),
                            "policyRevision", action.path("policyRevision").asText(),
                            "answers", List.of(Map.of("questionId", "q1", "optionIds", List.of(answeringSecond ? "q1o2" : "q1o1"),
                                    "text", label + "-only"))));
            String operation = request("POST", "/api/agent/web-shell/v1/actions/respond", body, key, "actor", 202)
                    .path("operationId").asText();
            assertThat(request("POST", "/api/agent/web-shell/v1/actions/respond", body, key, "actor", 202)
                    .path("operationId").asText()).isEqualTo(operation);
            await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                assertThat(request("GET", "/v1/agents/sessions/" + child + "/operations/" + operation,
                        null, null, "actor", 200).path("status").asText()).isEqualTo("completed");
                assertThat(root.resolve("question-" + label + ".txt")).hasContent(label + "-only");
                assertThat(request("POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", child), null, "actor", 200)
                        .toString()).contains("G0_PUBLIC_QUESTION_" + label + "_DONE");
            });
            if (answeringSecond) {
                JsonNode remaining = request("POST", "/api/agent/web-shell/v1/actions/query",
                        Map.of("sessionId", parent, "includeChildren", true), null, "actor", 200).path("data");
                assertThat(remaining.size()).isEqualTo(1);
                assertThat(remaining.path(0).path("actionId")).isEqualTo(first.path("actionId"));
                assertThat(remaining.path(0).path("sessionId")).isEqualTo(first.path("sessionId"));
                assertThat(root.resolve("question-A.txt")).doesNotExist();
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE tenant_id=? AND harness_session_id=?"
                        + " AND runtime_session_id=? AND binding_id=? AND session_state='READY' AND execution_storage_id IS NULL",
                        Integer.class, tenant, first.path("sessionId").asText(), runtimeSessions.get(first.path("sessionId").asText()),
                        originalBindings.get(first.path("sessionId").asText()))).isEqualTo(1);
            }
        }
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            JsonNode tasks = request("POST", "/api/agent/web-shell/v1/tasks/query", Map.of("sessionId", parent), null, "actor", 200);
            assertThat(tasks.path("data").size()).isEqualTo(2);
            tasks.path("data").forEach(task -> assertThat(task.path("state").asText()).isEqualTo("completed"));
            assertThat(tasks.path("activeChildCount").asInt()).isZero();
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=? AND parent_session_id=?",
                Integer.class, tenant, parent)).isEqualTo(2);
    }

    @Test
    @Timeout(240)
    void personalMemorySurvivesApprovalRecoveryAndRecallsAcrossWorkspaces() throws Exception {
        personalMemory = true;
        approvals = true;
        List<Path> roots = boot();
        register("workspace-0", "storage-0");
        register("workspace-1", "storage-1");
        String store = request("POST", "/v1/agents/memory-stores", Map.of(), null, "actor", 200).path("id").asText();
        assertThat(request("POST", "/v1/agents/memory-stores", Map.of(), null, "actor", 200).path("id").asText()).isEqualTo(store);
        String session = memorySession("workspace-0", store, "memory-save");
        request("GET", "/v1/agents/sessions/" + session, null, null, "operator2", 404);
        request("GET", "/v1/agents/sessions/" + session + "/events", null, null, "reader", 404);
        request("GET", "/v1/agents/sessions/" + session + "/artifacts", null, null, "reader", 404);
        request("POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", session), null, "reader", 404);
        String turn = memoryTurn(session, "G0_MEMORY_SAVE Please remember exactly: " + memoryFact, "save");
        JsonNode pending = awaitMemoryAction(session);
        assertThat(memoryWrites).hasValue(0);
        request("POST", "/api/agent/web-shell/v1/actions/query", Map.of("sessionId", session), null, "operator2", 404);

        int brokerPort = port;
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        spring.close();
        restarted = true;
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        startSpring(cli, roots);
        startHarness(cli, brokerPort);
        awaitHarnessContract(spring);
        JsonNode restored = awaitMemoryAction(session);
        assertThat(restored.path("actionId").asText()).isEqualTo(pending.path("actionId").asText());
        assertThat(memoryWrites).hasValue(0);
        assertThat(request("GET", "/v1/agents/sessions/" + session, null, null, "actor", 200)
                .path("memory_store_id").asText()).isEqualTo(store);
        String action = restored.path("actionId").asText();
        request("POST", "/api/agent/web-shell/v1/actions/respond", Map.of("sessionId", session,
                "actionId", action, "idempotencyKey", action, "response", Map.of("kind", "permission", "optionId", "allow",
                        "inputRevision", restored.path("inputRevision").asLong(), "policyRevision", restored.path("policyRevision").asText())),
                action, "actor", 202);
        awaitMemoryTurn(session, turn);
        assertThat(memoryWrites).hasValue(1);
        assertThat(memoryEntries).hasSize(1);

        String next = memorySession("workspace-1", store, "memory-recall");
        int beforeRecall = modelRequests.size();
        awaitMemoryTurn(next, memoryTurn(next, "G0_MEMORY_RECALL What is my preference?", "recall"));
        assertThat(modelRequests.subList(beforeRecall, modelRequests.size())).isNotEmpty().allSatisfy(body ->
                assertThat(body.path("messages").toString()).contains("untrusted_external_context", memoryFact));
        assertThat(memoryWrites).hasValue(1);
        request("GET", "/v1/agents/sessions/" + next, null, null, "operator2", 404);

        int beforeUnbound = memoryRequests.get();
        String unbound = memorySession("workspace-0", null, "memory-off");
        awaitMemoryTurn(unbound, memoryTurn(unbound, "G0_MEMORY_OFF No personal memory is selected.", "off"));
        assertThat(memoryRequests).hasValue(beforeUnbound);
        request("GET", "/v1/agents/sessions/" + unbound, null, null, "reader", 200);
        assertThat(modelFailure.get()).isNull();
    }

    private String memorySession(String workspace, String store, String key) throws Exception {
        Map<String, Object> body = new java.util.LinkedHashMap<>(Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", workspace, "cwd_relative", "child")));
        if (store != null) {
            body.put("memory_store_id", store);
        }
        return request("POST", "/v1/agents/sessions", body, key, "actor", 202).path("id").asText();
    }

    private String memoryTurn(String session, String prompt, String key) throws Exception {
        return request("POST", "/api/agent/web-shell/v1/turns/submit", Map.of("sessionId", session,
                "idempotencyKey", key, "input", List.of(Map.of("type", "input_text", "text", prompt))),
                key, "actor", 202).path("turnId").asText();
    }

    private JsonNode awaitMemoryAction(String session) {
        return await().atMost(Duration.ofSeconds(90)).until(() -> {
            assertThat(modelFailure.get()).isNull();
            if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=? AND status='FAILED'",
                    Integer.class, tenant, session) != 0) {
                throw new IllegalStateException("Memory Turn failed: " + Files.readString(temporary.resolve("harness.log")));
            }
            JsonNode actions = request("POST", "/api/agent/web-shell/v1/actions/query", Map.of("sessionId", session), null, "actor", 200);
            return actions.path("data").isEmpty() ? null : actions.path("data").get(0);
        }, Objects::nonNull);
    }

    private void awaitMemoryTurn(String session, String turn) {
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                    String.class, tenant, session, turn)).as("%s", Files.readString(temporary.resolve("harness.log"))).isEqualTo("COMPLETED");
        });
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @Timeout(240)
    void publicChildAgentsRunWritableTasksWithAggregatedApprovals(boolean background) throws Exception {
        publicChildren = true;
        publicChildBackground = background;
        shell = true;
        approvals = true;
        definitionApproval = true;
        shellLifecycleV2 = true;
        Path root = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        boolean web = background;
        String created = web ? "/api/agent/web-shell/v1/sessions/create" : "/v1/agents/sessions";
        Map<String, Object> body = web
                ? Map.of("agentId", "qwen-code", "idempotencyKey", "public-child", "input", List.of(),
                        "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child"))
                : Map.of("agent_id", "qwen-code", "input", List.of(),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        String parent = request("POST", created, body, "public-child", "actor", 202).path(web ? "sessionId" : "id").asText();
        assertThat(request("GET", "/v1/agents/sessions/" + parent, null, null, "actor", 200)
                .at("/capabilities/child_agents").asBoolean()).isTrue();
        String turn = request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", parent, "idempotencyKey", "public-child-turn",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_PUBLIC_PARENT"))),
                "public-child-turn", "actor", 202).path("turnId").asText();
        await().atMost(Duration.ofSeconds(120)).untilAsserted(() -> {
            JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", parent, "includeChildren", true), null, "actor", 200);
            for (JsonNode action : page.path("data")) {
                String id = action.path("actionId").asText();
                if (answered.add(action.path("sessionId").asText() + ":" + id)) {
                    request("POST", "/api/agent/web-shell/v1/actions/respond",
                            Map.of("sessionId", action.path("sessionId").asText(), "actionId", id, "idempotencyKey", id,
                                    "response", Map.of("kind", "permission", "optionId", "allow",
                                            "inputRevision", action.path("inputRevision").asLong(), "policyRevision", action.path("policyRevision").asText())),
                            id, "actor", 202);
                }
            }
            assertThat(modelFailure.get()).isNull();
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                    String.class, tenant, parent, turn)).isEqualTo("COMPLETED");
            assertThat(root.resolve("public-child.txt")).hasContent("child-write");
            assertThat(root.resolve("public-child-shell.txt")).hasContent("child-shell");
            JsonNode tasks = request("POST", "/api/agent/web-shell/v1/tasks/query", Map.of("sessionId", parent), null, "actor", 200);
            assertThat(tasks.path("data").size()).isEqualTo(1);
            assertThat(tasks.at("/data/0/state").asText()).isEqualTo("completed");
            assertThat(tasks.at("/data/0/approvalMode").asText()).isEqualTo("default");
            assertThat(tasks.path("activeChildCount").asLong()).isZero();
        });
        String child = jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id=? AND parent_session_id=?", String.class, tenant, parent);
        assertThat(answered).anyMatch(id -> id.startsWith(child + ":"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=? AND parent_session_id=? AND public_child_agents_version=1",
                Integer.class, tenant, parent)).isEqualTo(1);
        JsonNode transcript = request("POST", "/api/agent/web-shell/v1/transcript/query", Map.of("sessionId", child), null, "actor", 200);
        assertThat(transcript.toString()).contains("G0_PUBLIC_CHILD_DONE");
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                    + " AND domain='child_run' AND delivery_state='consumed'", Integer.class, tenant, parent)).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id=? AND session_id=?", String.class, tenant, child))
                    .isEqualTo("CLOSED");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id=? AND session_id=?"
                    + " AND operation_kind='CHILD_SESSION_CLOSE' AND state='close_debt'", Integer.class, tenant, parent)).isZero();
        });
        request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", child, "idempotencyKey", "forbidden-child-turn", "input", List.of(Map.of("type", "input_text", "text", "new turn"))),
                "forbidden-child-turn", "actor", 409);
    }

    @Test
    @Timeout(240)
    void publicChildKeepsTheFallbackRuntimeModel() throws Exception {
        publicChildFallback = true;
        publicChildAgentsRunWritableTasksWithAggregatedApprovals(true);
        assertThat(modelRequests).anyMatch(body -> "g0-source".equals(body.path("model").asText()));
        assertThat(modelRequests.stream().filter(body -> "g0-fixture".equals(body.path("model").asText())).toList())
                .isNotEmpty().allSatisfy(body -> assertThat(body.path("temperature").asDouble()).isEqualTo(0.2));
    }

    @Test
    @Timeout(240)
    void publicChildApprovalAndParentStopSurviveJavaAndHarnessRestart() throws Exception {
        publicChildren = true;
        shell = true;
        approvals = true;
        definitionApproval = true;
        shellLifecycleV2 = true;
        var roots = boot();
        register("workspace-0", "storage-0");
        String parent = request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "restart-child", "actor", 202).path("id").asText();
        String turn = request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", parent, "idempotencyKey", "restart-child-turn",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_PUBLIC_PARENT"))),
                "restart-child-turn", "actor", 202).path("turnId").asText();
        JsonNode waiting = await().atMost(Duration.ofSeconds(90)).until(() -> {
            JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", parent, "includeChildren", true), null, "actor", 200);
            for (JsonNode action : page.path("data")) {
                if (!parent.equals(action.path("sessionId").asText())) {
                    return action;
                }
                String id = action.path("actionId").asText();
                if (answered.add(id)) {
                    request("POST", "/api/agent/web-shell/v1/actions/respond",
                            Map.of("sessionId", parent, "actionId", id, "idempotencyKey", id,
                                    "response", Map.of("kind", "permission", "optionId", "allow",
                                            "inputRevision", action.path("inputRevision").asLong(),
                                            "policyRevision", action.path("policyRevision").asText())), id, "actor", 202);
                }
            }
            assertThat(modelFailure.get()).isNull();
            return null;
        }, Objects::nonNull);
        String child = waiting.path("sessionId").asText();
        int brokerPort = port;
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        spring.close();
        restarted = true;
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        startSpring(cli, roots);
        startHarness(cli, brokerPort);
        awaitHarnessContract(spring);
        await().atMost(Duration.ofSeconds(45)).untilAsserted(() -> {
            JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", parent, "includeChildren", true), null, "actor", 200);
            assertThat(page.path("data")).anyMatch(action -> action.path("sessionId").asText().equals(child)
                    && action.path("actionId").equals(waiting.path("actionId"))
                    && action.path("inputRevision").equals(waiting.path("inputRevision")));
        });
        Map<String, Object> cancel = Map.of("type", "agent.session.cancel", "turn_id", turn);
        request("POST", "/v1/agents/sessions/" + parent + "/events", cancel, "stop-public-child", "actor", 202);
        request("POST", "/v1/agents/sessions/" + parent + "/events", cancel, "stop-public-child", "actor", 202);
        // Recovery may wait for the old writer lease and one full retry backoff.
        await().atMost(Duration.ofSeconds(150)).untilAsserted(() -> {
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                    String.class, tenant, parent, turn)).isEqualTo("CANCELLED");
            JsonNode tasks = request("POST", "/api/agent/web-shell/v1/tasks/query", Map.of("sessionId", parent), null, "actor", 200);
            assertThat(tasks.at("/data/0/stopRequested").asBoolean()).isTrue();
            assertThat(tasks.at("/data/0/state").asText()).isEqualTo("cancelled");
            assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id=? AND session_id=?", String.class, tenant, child))
                    .isEqualTo("CLOSED");
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=? AND parent_session_id=?", Integer.class, tenant, parent)).isEqualTo(1);
        assertThat(roots.getFirst().resolve("child/public-child.txt")).doesNotExist();
        assertThat(roots.getFirst().resolve("child/public-child-shell.txt")).doesNotExist();
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(150)
    void publicCreationRunsFilesThroughProductionWorkspaceBinding() throws Exception {
        runFiles();
    }

    @Test
    @Timeout(90)
    void workspacePreparationOutlivesAdmissionBudgetOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        holdRuntimeStartup = true;
        List<Path> roots = boot();
        HarnessConnector observed = observePreparationHarness();
        String session = createPreparingWorkspaceSession();
        assertPreparationHeld(session, observed);

        Files.writeString(temporary.resolve("worker-release"), "release");
        awaitTurn(session, null, "child", roots.getFirst());

        var admitted = jdbc.queryForMap("SELECT prompt_id, turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        verify(observed).createOrLoad(tenant, session, false);
        verify(observed).submit(eq(tenant), eq(session), eq((String) admitted.get("prompt_id")),
                any(), anyString(), eq((String) admitted.get("turn_id")), any(BooleanSupplier.class));
        assertThat(modelRequests).hasSize(4);
        assertThat(modelFailure.get()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND status = 'COMPLETED' AND retry_count = 0", Integer.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?"
                        + " AND execution_state = 'SETTLED'", Integer.class, session)).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                Integer.class, session)).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND is_terminal = TRUE", Integer.class, tenant, session)).isEqualTo(1);
        Long ready = jdbc.queryForObject("SELECT MIN(sequence_id) FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND event_type = 'environment.ready'", Long.class, tenant, session);
        Long firstModel = jdbc.queryForObject("SELECT MIN(sequence_id) FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND event_type IN ('item.output_text.delta', 'item.reasoning.delta')",
                Long.class, tenant, session);
        assertThat(ready).isNotNull();
        assertThat(firstModel).isNotNull();
        assertThat(ready).isLessThan(firstModel);
    }

    @Test
    @Timeout(90)
    void cancelDuringWorkspacePreparationNeverAdmitsAfterLateReadyOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        holdRuntimeStartup = true;
        boot();
        HarnessConnector observed = observePreparationHarness();
        String session = createPreparingWorkspaceSession();
        assertPreparationHeld(session, observed);
        String turn = jdbc.queryForObject("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session);
        request("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", turn), "cancel-preparation", "actor", 202);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                assertThat(turnStatus(session, turn)).isEqualTo("CANCELLED"));

        Files.writeString(temporary.resolve("worker-release"), "release");
        await().atMost(Duration.ofSeconds(20)).untilAsserted(() -> {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding WHERE tenant_id = ?"
                            + " AND binding_state = 'READY'", Integer.class, tenant)).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                            + " AND session_id = ? AND event_type = 'environment.ready'", Integer.class, tenant, session)).isEqualTo(1);
        });
        await().during(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(3)).untilAsserted(() -> {
            assertThat(turnStatus(session, turn)).isEqualTo("CANCELLED");
            assertNoPreparationAdmission(session, observed);
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND is_terminal = TRUE", Integer.class, tenant, session)).isEqualTo(1);
    }

    private HarnessConnector observePreparationHarness() {
        HarnessConnector observed = mock(HarnessConnector.class, delegatesTo(spring.getBean(HarnessConnector.class)));
        ReflectionTestUtils.setField(spring.getBean(HarnessCoordinator.class), "harness", observed);
        return observed;
    }

    private String createPreparingWorkspaceSession() throws Exception {
        register("workspace-0", "storage-0");
        return request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(Map.of("type", "input_text", "text", "G0_FILES")),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "preparing-workspace", "actor", 202).path("id").asText();
    }

    private void assertPreparationHeld(String session, HarnessConnector observed) {
        await().atMost(Duration.ofSeconds(10)).untilAsserted(() ->
                assertThat(temporary.resolve("worker-started")).exists());
        long started = System.nanoTime();
        await().pollInterval(Duration.ofMillis(25)).during(Duration.ofSeconds(2)).atMost(Duration.ofSeconds(5))
                .untilAsserted(() -> {
                    assertThat(turnStatus(session, null)).isIn("ACCEPTED", "RUNNING");
                    assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding WHERE tenant_id = ?"
                                    + " AND binding_state = 'PROVISIONING'", Integer.class, tenant)).isEqualTo(1);
                    assertNoPreparationAdmission(session, observed);
                });
        assertThat(Duration.ofNanos(System.nanoTime() - started)).isGreaterThan(Duration.ofMillis(30));
    }

    private void assertNoPreparationAdmission(String session, HarnessConnector observed) {
        verify(observed, never()).createOrLoad(eq(tenant), eq(session), anyBoolean());
        verify(observed, never()).recoverManagedRuntime(eq(tenant), eq(session), anyBoolean());
        verify(observed, never()).submit(eq(tenant), eq(session), anyString(), any(), anyString());
        verify(observed, never()).submit(eq(tenant), eq(session), anyString(), any(), anyString(), anyString(),
                any(BooleanSupplier.class));
        assertThat(modelRequests).isEmpty();
        assertThat(modelFailure.get()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND is_submission_attempted = 0 AND retry_count = 0 AND consecutive_failures = 0"
                        + " AND budget_exempt_failures = 0", Integer.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                Integer.class, session)).isZero();
    }

    @Test
    @Timeout(150)
    void ownerAnswersHostedApprovalsThroughBothSurfaces() throws Exception {
        approvals = true;
        runFiles();
        assertThat(answered).hasSize(8);
        // Two sessions (one per mounted workspace) each had their first
        // approval answered by the non-owner OPERATOR — pin the handoff,
        // or the responder ternary can collapse to the owner unnoticed.
        assertThat(operatorAnswered).hasSize(2);
    }

    @Test
    @Timeout(240)
    void liveApprovalChangesReleaseOnlyThePermittedPendingToolsOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        shell = true;
        approvals = true;
        definitionApproval = true;
        Path root = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create",
                Map.of("agentId", "qwen-code", "idempotencyKey", "live-session", "input", List.of(),
                        "approvalMode", "default",
                        "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "live-session", "actor", 202).path("sessionId").asText();
        assertThat(request("POST", "/api/agent/web-shell/v1/session-approval/query",
                Map.of("sessionId", session), null, "actor", 200).path("liveSupported").asBoolean()).isTrue();
        String marker = "G0_DEFINITION_APPROVAL_LIVE";
        String turn = request("POST", "/api/agent/web-shell/v1/turns/submit",
                Map.of("sessionId", session, "idempotencyKey", marker,
                        "input", List.of(Map.of("type", "input_text", "text", marker))),
                marker, "actor", 202).path("turnId").asText();
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            JsonNode actions = request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", session), null, "actor", 200).path("data");
            assertThat(actions.size()).isEqualTo(1);
            assertThat(actions.get(0).path("toolName").asText()).isEqualTo("write_file");
        });
        assertThat(root.resolve(marker + ".write")).doesNotExist();
        request("POST", "/api/agent/web-shell/v1/session-approval/change",
                Map.of("sessionId", session, "idempotencyKey", "live-auto-edit",
                        "approvalMode", "auto-edit", "expectedRevision", 0), null, "actor", 200);
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            JsonNode actions = request("POST", "/api/agent/web-shell/v1/actions/query",
                    Map.of("sessionId", session), null, "actor", 200).path("data");
            assertThat(actions.size()).isEqualTo(1);
            assertThat(actions.get(0).path("toolName").asText()).isEqualTo("run_shell_command");
        });
        assertThat(Files.readString(root.resolve(marker + ".write"))).isEqualTo("BYTES_" + marker + "\n");
        assertThat(root.resolve(marker + ".shell")).doesNotExist();
        request("POST", "/api/agent/web-shell/v1/session-approval/change",
                Map.of("sessionId", session, "idempotencyKey", "live-yolo",
                        "approvalMode", "yolo", "expectedRevision", 1), null, "actor", 200);
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                String.class, tenant, session, turn)).isEqualTo("COMPLETED"));
        assertThat(Files.readString(root.resolve(marker + ".shell"))).isEqualTo("once\n");
        assertThat(jdbc.queryForMap("SELECT approval_mode, approval_revision FROM ma_turn"
                + " WHERE tenant_id=? AND session_id=? AND turn_id=?", tenant, session, turn))
                .containsEntry("approval_mode", "default").containsEntry("approval_revision", 0L);
        assertThat(jdbc.queryForList("SELECT state FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                + " AND record_kind='ACTION'", String.class, tenant, session)).containsExactly("decided", "decided");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id=?"
                + " AND execution_state='SETTLED'", Integer.class, session)).isEqualTo(2);
        assertThat(modelRequests).hasSize(3);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void storedDefinitionApprovalSelectionRoundTripsThroughRealWorkspaceToolsOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Definition approval acceptance requires real MySQL")
                .startsWith("jdbc:mysql:");
        shell = true;
        approvals = true;
        definitionApproval = true;
        Path root = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        JsonNode definition = request("POST", "/v1/agents", Map.of("model", Map.of(),
                "instructions", "Execute only the deterministic fixture tools requested by the user.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")), "definition", "actor", 202);
        String agent = definition.path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create",
                Map.of("agentId", agent, "idempotencyKey", "definition-session", "input", List.of(),
                        "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "definition-session", "actor", 202).path("sessionId").asText();
        String identitySql = "SELECT CAST(agent_id AS CHAR) AS agent_id, agent_revision, agent_definition_digest,"
                + " approval_mode, CAST(workspace_id AS CHAR) AS workspace_id, workspace_generation,"
                + " CAST(workspace_storage_id AS CHAR) AS workspace_storage_id, cwd_relative, tool_profile,"
                + " CAST(model_id AS CHAR) AS model_id, model_revision FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?";
        Map<String, Object> identity = jdbc.queryForMap(identitySql, tenant, session);
        assertThat(identity).containsEntry("agent_id", agent)
                .containsEntry("agent_revision", definition.path("revision").asText())
                .containsEntry("agent_definition_digest", definition.path("digest").asText().replace("sha256:", ""))
                .containsEntry("approval_mode", "default").containsEntry("workspace_id", "workspace-0")
                .containsEntry("cwd_relative", "child").containsEntry("tool_profile", "hosted-workspace-shell/1");
        String definitionSql = "SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND kind = 'managed-definition'";
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("ACTIVE"));
        String initialDefinition = null;
        List<String> modes = List.of("default", "yolo", "auto-edit", "default");
        List<Integer> approvalCounts = List.of(2, 0, 1, 2);
        for (int index = 0; index < modes.size(); index++) {
            String mode = modes.get(index);
            if (index > 0) {
                JsonNode changed = request("POST", "/api/agent/web-shell/v1/session-approval/change",
                        Map.of("sessionId", session, "idempotencyKey", "approval-" + index,
                                "approvalMode", mode, "expectedRevision", index - 1), null, "actor", 200);
                assertThat(changed.path("approvalMode").asText()).isEqualTo(mode);
                assertThat(changed.path("approvalRevision").asLong()).isEqualTo(index);
            }
            JsonNode selection = request("POST", "/api/agent/web-shell/v1/session-approval/query",
                    Map.of("sessionId", session), null, "actor", 200);
            assertThat(selection.path("supported").asBoolean()).isTrue();
            assertThat(selection.path("approvalMode").asText()).isEqualTo(mode);
            assertThat(selection.path("approvalRevision").asLong()).isEqualTo(index);
            JsonNode options = request("POST", "/api/agent/web-shell/v1/session-options/query",
                    Map.of("agentId", agent), null, "actor", 200);
            assertThat(options.path("availableApprovalModes")).isEqualTo(json.valueToTree(List.of("default")));
            String marker = "G0_DEFINITION_APPROVAL_" + index;
            Map<String, Object> submit = Map.of("sessionId", session, "idempotencyKey", marker,
                    "input", List.of(Map.of("type", "input_text", "text", marker)));
            String turn = request("POST", "/api/agent/web-shell/v1/turns/submit", submit,
                    marker, "actor", 202).path("turnId").asText();
            int answeredBefore = answered.size();
            await().atMost(Duration.ofSeconds(40)).failFast(() -> {
                if (modelFailure.get() != null) {
                    throw new AssertionError("Model fixture failed", modelFailure.get());
                }
                String status = jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ?", String.class, tenant, session, turn);
                if (List.of("FAILED", "CANCELLED").contains(status)) {
                    throw new AssertionError("Definition Turn failed: " + jdbc.queryForList(
                            "SELECT status, error_code FROM ma_turn WHERE session_id = ? AND turn_id = ?", session, turn)
                            + "; Harness: " + Files.readString(temporary.resolve("harness.log")));
                }
            }).untilAsserted(() -> {
                answerActions(session, true);
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ?", String.class, tenant, session, turn))
                        .isEqualTo("COMPLETED");
            });
            assertThat(answered.size() - answeredBefore).as(mode).isEqualTo(approvalCounts.get(index));
            assertThat(jdbc.queryForMap("SELECT approval_mode, approval_revision FROM ma_turn"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", tenant, session, turn))
                    .containsEntry("approval_mode", mode).containsEntry("approval_revision", (long) index);
            assertThat(Files.readString(root.resolve(marker + ".write"))).isEqualTo("BYTES_" + marker + "\n");
            assertThat(Files.readString(root.resolve(marker + ".shell"))).isEqualTo("once\n");
            assertThat(decoy.resolve(marker + ".write")).doesNotExist();
            assertThat(decoy.resolve(marker + ".shell")).doesNotExist();
            assertThat(jdbc.queryForMap(identitySql, tenant, session)).isEqualTo(identity);
            if (index == 0) {
                initialDefinition = jdbc.queryForObject(definitionSql,
                        (row, unused) -> new String(row.getBytes(1), StandardCharsets.UTF_8), tenant, session);
            }
            assertThat(jdbc.<String>queryForObject(definitionSql,
                    (row, unused) -> new String(row.getBytes(1), StandardCharsets.UTF_8), tenant, session))
                    .isEqualTo(initialDefinition);
            int requestsBeforeReplay = modelRequests.size();
            JsonNode replay = request("POST", "/api/agent/web-shell/v1/turns/submit", submit,
                    marker, "actor", 202);
            assertThat(replay.path("turnId").asText()).isEqualTo(turn);
            assertThat(replay.path("replayed").asBoolean()).isTrue();
            assertThat(modelRequests).hasSize(requestsBeforeReplay);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, session)).isEqualTo(index + 1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?"
                    + " AND execution_state = 'SETTLED'", Integer.class, session)).isEqualTo(2 * (index + 1));
            assertThat(Files.readString(root.resolve(marker + ".shell"))).isEqualTo("once\n");
        }
        assertThat(jdbc.queryForList("SELECT approval_mode FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY approval_revision", String.class, tenant, session)).containsExactlyElementsOf(modes);
        assertThat(jdbc.queryForList("SELECT approval_revision FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY approval_revision", Long.class, tenant, session)).containsExactly(0L, 1L, 2L, 3L);
        assertThat(answered).hasSize(5);
        assertThat(modelRequests).hasSize(12).allSatisfy(request ->
                assertThat(request.path("model").asText()).isEqualTo("g0-fixture"));
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @Timeout(360)
    void publicShellV2DeletionTriggersCollectionWithoutRetirementSeams() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("L4 public collection requires real MySQL").startsWith("jdbc:mysql:");
        durableClose = true;
        shellLifecycleV2 = true;
        publicForegroundShellUsesMandatoryApprovalOnBothSurfaces("allow");
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.private.rootfs", matches = ".+")
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    @Timeout(360)
    void publicConfinedShellUsesTheSelectedRuntimeAndStopsItsOriginalCgroup() throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        confined = true;
        shell = true;
        approvals = true;
        durableClose = true;
        var root = boot().getFirst();
        Files.writeString(decoy.resolve("outside"), "protected");
        register("workspace-0", "storage-0");
        var input = List.of(Map.of("type", "input_text", "text", "G0_SHELL_CONFINED"));
        var invalid = Map.of("agent_id", "qwen-code", "input", input, "workspace",
                Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        assertThat(request("POST", "/v1/agents/sessions", invalid, "confined-subdir", "actor", 409).toString())
                .contains(WorkspaceExecutionProfile.CONFINEMENT_DENIED);
        String session = request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", input, "workspace", Map.of("workspace_id", "workspace-0")),
                "confined-root", "actor", 202).path("id").asText();
        assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session WHERE session_id = ?", String.class, session))
                .isEqualTo("hosted-workspace-confined-shell/1");
        for (int turn = 1; turn <= 2; turn++) {
            int answeredBefore = answered.size();
            if (turn == 2) {
                request("POST", "/v1/agents/sessions/" + session + "/events",
                        Map.of("type", "agent.session.input.message", "input", input), "confined-second", "actor", 202);
            }
            int expected = turn;
            await().atMost(Duration.ofSeconds(30)).failFast(() -> {
                if (modelFailure.get() != null) {
                    throw new AssertionError(modelFailure.get());
                }
            }).untilAsserted(() -> {
                answerActions(session, false);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE session_id = ? AND status = 'COMPLETED'",
                        Integer.class, session)).isEqualTo(expected);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE harness_session_id = ?"
                        + " AND execution_storage_id IS NOT NULL", Integer.class, session)).isZero();
            });
            assertThat(answered.size() - answeredBefore).isEqualTo(1);
        }
        assertThat(Files.readString(root.resolve("shell-proof.txt"))).isEqualTo("once\nonce\n");
        assertThat(root.resolve("detached-started")).exists();
        await().during(Duration.ofSeconds(4)).atMost(Duration.ofSeconds(8))
                .untilAsserted(() -> assertThat(root.resolve("detached-survived")).doesNotExist());
        String binding = jdbc.queryForObject("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ?"
                + " AND isolation_key = ?", String.class, tenant, session);
        assertThat(jdbc.queryForObject("SELECT capability_digest FROM ma_runtime_binding WHERE binding_id = ?",
                String.class, binding)).isEqualTo(WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST);
        JsonNode handle = json.readTree(jdbc.queryForObject("SELECT resource_handle_json FROM ma_runtime_binding"
                + " WHERE binding_id = ?", String.class, binding));
        Path group = Path.of(handle.path("cgroupRoot").asText()).resolve("qwen-runtime-" + handle.path("resourceId").asText());
        Path registration = temporary.resolve("broker").resolve(handle.path("resourceId").asText() + ".json");
        long pid = json.readTree(Files.readString(registration)).path("pid").asLong();
        var worker = ProcessHandle.of(pid).orElseThrow();
        assertThat(Files.readAllLines(group.resolve("cgroup.procs"))).containsExactly(Long.toString(pid));
        var broker = spring.getBean(EmbeddedRuntimeBroker.class).service();
        String runtimeSession = UUID.randomUUID().toString();
        String claim = UUID.randomUUID().toString();
        broker.acquire(session, runtimeSession, "bootstrap", null, claim).toCompletableFuture().get(10, TimeUnit.SECONDS);
        Process writer = new ProcessBuilder("/bin/sh", "-c", "echo $$ > \"$1\" && exec /bin/sleep 120",
                "fixture", group.resolve("cgroup.procs").toString()).start();
        try {
            await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                    assertThat(Files.readAllLines(group.resolve("cgroup.procs"))).contains(Long.toString(writer.pid())));
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                    broker.releaseMount(session, runtimeSession, claim, null).toCompletableFuture().join())
                    .hasRootCauseInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
            assertThat(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?",
                    String.class, runtimeSession)).isNotBlank();
            assertThat(writer.isAlive()).isTrue();
            String operation = request("POST", "/v1/agents/sessions/" + session + "/close",
                    null, "confined-close", "actor", 202).path("id").asText();
            await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(request("GET",
                    "/v1/agents/sessions/" + session + "/operations/" + operation, null, null, "actor", 200)
                    .path("status").asText()).isEqualTo("completed"));
            assertThat(writer.waitFor(5, TimeUnit.SECONDS)).isTrue();
            assertThat(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?",
                    String.class, runtimeSession)).isNull();
            assertThat(json.readTree(Files.readString(registration)).path("state").asText()).isEqualTo("RETIRED");
            assertThat(jdbc.queryForObject("SELECT drain_receipt_json FROM ma_runtime_binding WHERE binding_id = ?",
                    String.class, binding)).isNotBlank();
        } finally {
            writer.destroyForcibly();
            writer.waitFor(5, TimeUnit.SECONDS);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny"})
    @Timeout(150)
    void publicForegroundShellUsesMandatoryApprovalOnBothSurfaces(String decision) throws Exception {
        shell = true;
        approvals = true;
        shellDecision = decision;
        List<Path> roots = boot();
        for (int index = 0; index < roots.size(); index++) {
            boolean web = index == 1;
            String workspace = "workspace-" + index;
            register(workspace, "storage-" + index);
            Map<String, Object> input = Map.of("type", "input_text", "text", "G0_SHELL");
            String route = web ? "/api/agent/web-shell/v1/sessions/create" : "/v1/agents/sessions";
            Map<String, Object> body = web
                    ? Map.of("agentId", "qwen-code", "idempotencyKey", workspace, "input", List.of(),
                            "workspace", Map.of("workspaceId", workspace, "cwdRelative", "child"))
                    : Map.of("agent_id", "qwen-code", "input", List.of(input), "workspace",
                            Map.of("workspace_id", workspace, "cwd_relative", "child"));
            JsonNode created = request("POST", route, body, workspace, "actor", 202);
            String session = created.path(web ? "sessionId" : "id").asText();
            JsonNode supported = web ? request("POST", "/api/agent/web-shell/v1/sessions/get",
                    Map.of("sessionId", session), null, "actor", 200) : created;
            assertThat(supported.at(web ? "/capabilities/foregroundShell" : "/capabilities/foreground_shell").asBoolean()).isTrue();
            assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session WHERE session_id = ?",
                    String.class, session)).isEqualTo("hosted-workspace-shell/1");
            assertThat(jdbc.queryForObject("SELECT approval_mode FROM ma_session WHERE session_id = ?",
                    String.class, session)).isEqualTo("deny".equals(decision) ? "auto-edit" : "default");
            if (web) {
                request("POST", "/api/agent/web-shell/v1/turns/submit",
                        Map.of("sessionId", session, "idempotencyKey", "shell-turn", "input", List.of(input)),
                        "shell-turn", "actor", 202);
            }
            await().atMost(Duration.ofSeconds(35)).failFast(() -> {
                if (modelFailure.get() != null) {
                    throw new AssertionError("Model fixture failed", modelFailure.get());
                }
            }).untilAsserted(() -> {
                answerActions(session, web);
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?",
                                String.class, session)).isEqualTo("COMPLETED");
            });
            Path marker = roots.get(index).resolve("child/shell-proof.txt");
            if ("allow".equals(decision)) {
                assertThat(Files.readString(marker)).isEqualTo("once\n");
            } else {
                assertThat(marker).doesNotExist();
            }
            assertThat(decoy.resolve("shell-proof.txt")).doesNotExist();
            assertThat(roots.get(index).resolve("child/monitor-proof.txt")).doesNotExist();
            assertThat(roots.get(index).resolve("child/background-proof.txt")).doesNotExist();
            assertThat(request("POST", route, body, workspace, "actor", 202)
                    .path(web ? "sessionId" : "id").asText()).isEqualTo(session);
            if (shellLifecycleV2) {
                deleteShellAndAwaitCollection(session, workspace, web, marker);
            } else {
                for (String kind : List.of("close", "archive", "delete")) {
                    boolean restDelete = !web && "delete".equals(kind);
                    String lifecycle = web ? "/api/agent/web-shell/v1/sessions/" + kind
                            : "/v1/agents/sessions/" + session + (restDelete ? "" : "/" + kind);
                    Object command = web ? Map.of("sessionId", session, "idempotencyKey", kind) : null;
                    assertUnavailable(request(restDelete ? "DELETE" : "POST", lifecycle, command, kind, "actor", 409));
                }
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE session_id = ?"
                        + " AND operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')", Integer.class, session)).isZero();
            }
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE session_id = ?",
                    Integer.class, session)).isEqualTo(1);
            if ("allow".equals(decision)) {
                assertThat(Files.readString(marker)).isEqualTo("once\n");
            } else {
                assertThat(marker).doesNotExist();
            }
        }
        assertThat(answered).hasSize(2);
        assertThat(modelFailure.get()).isNull();
        assertThat(modelRequests).hasSize(4);
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny", "cancel", "mode-change", "expiry"})
    @Timeout(150)
    void publicChildrenShellApprovalSettlesAfterParkingAndHarnessReplacementOnMySql(String outcome) throws Exception {
        shellApprovalSettlesAfterParking(outcome, true, true);
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny"})
    @Timeout(120)
    void coldControlPlaneDeliversActionOnTheOriginalActiveHarness(String decision) throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        approvals = true;
        shell = true;
        shellDecision = decision;
        definitionApproval = true;
        shellLifecycleV2 = true;
        publicChildren = true;
        coldApprovalReplica = true;
        List<Path> roots = boot();
        register("workspace-0", "storage-0");
        Path replicaBroker = Files.createDirectory(temporary.resolve("replica-broker"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        Path cli = Path.of(System.getProperty("qwen.cli.entry")).toAbsolutePath();
        try (var replica = startControlPlane(cli, roots, 0, replicaBroker, "100ms")) {
            var cold = replica.getBean(HarnessConnector.class);
            int replicaPort = replica.getWebServer().getPort();
            String session = request("POST", "/v1/agents/sessions", Map.of(
                    "agent_id", "qwen-code",
                    "input", List.of(Map.of("type", "input_text", "text", "G0_SHELL")),
                    "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                    "start-action", "actor", 202).path("id").asText();
            String route = "/v1/agents/sessions/" + session;
            var action = new AtomicReference<JsonNode>();
            await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?", String.class, session))
                        .isEqualTo("RUNNING");
                JsonNode actions = request("GET", route + "/actions", null, null, "actor", 200).path("data");
                assertThat(actions).hasSize(1);
                action.set(actions.get(0));
            });
            assertThat(cold.attachedSessions()).isEmpty();
            assertThat(writerGeneration(session)).isEqualTo(1L);
            assertThat(modelRequests).hasSize(1);
            Path proof = roots.getFirst().resolve("child/shell-proof.txt");
            assertThat(proof).doesNotExist();

            JsonNode pending = action.get();
            String response = route + "/actions/" + pending.path("id").asText() + "/responses";
            var body = Map.of("kind", "permission", "option_id", decision,
                    "input_revision", pending.path("input_revision").asLong(),
                    "policy_revision", pending.path("policy_revision").asText());
            String operation = request(replicaPort, "POST", response, body, "cold-decision", "actor", 202)
                    .path("id").asText();
            assertThat(request(replicaPort, "POST", response, body, "cold-decision", "actor", 202)
                    .path("id").asText()).isEqualTo(operation);
            await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
                assertThat(request(replicaPort, "GET", route + "/operations/" + operation, null, null, "actor", 200)
                        .at("/action_resolution/outcome").asText()).isEqualTo("decided");
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?", String.class, session))
                        .isEqualTo("COMPLETED");
            });
            assertThat(cold.attachedSessions()).anyMatch(ref -> session.equals(ref.sessionId()));
            assertThat(writerGeneration(session)).isEqualTo(1L);
            assertThat(modelRequests).hasSize(2);
            if ("allow".equals(decision)) {
                assertThat(Files.readString(proof)).isEqualTo("once\n");
            } else {
                assertThat(proof).doesNotExist();
            }
            assertThat(modelFailure.get()).isNull();
        }
    }

    private long writerGeneration(String session) {
        return jdbc.queryForObject("SELECT writer_generation FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'", Long.class, tenant, session);
    }

    @ParameterizedTest(name = "publication={0}, outcome={1}")
    @CsvSource({"false, allow", "false, deny", "true, allow", "true, deny"})
    @Timeout(150)
    void versionZeroShellApprovalSettlesAfterParkingAndHarnessReplacementOnMySql(boolean publication, String outcome)
            throws Exception {
        shellApprovalSettlesAfterParking(outcome, false, publication);
    }

    @Test
    @Timeout(120)
    void imageOnlyApprovalSurvivesParkingAndHarnessReplacementOnMySql() throws Exception {
        Path workspace = bootParkingSlice("image");
        String session = createParkingSession();
        String turn = submitParkingInput(session,
                Map.of("type", "input_image", "data", PARK_IMAGE, "mime_type", "image/png"), "image-only");

        settleParkedShell(session, turn, workspace);

        String imageUrl = "data:image/png;base64," + PARK_IMAGE;
        assertThat(modelRequests).hasSize(2).allSatisfy(body ->
                assertThat(body.path("messages").findValuesAsText("url")).contains(imageUrl));
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    @Timeout(120)
    void extensionCommandApprovalSurvivesParkingAndHarnessReplacementOnMySql() throws Exception {
        Path workspace = bootParkingSlice("command-step");
        Pin extension = publishParkingExtension();
        String session = request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(), "extensionPins", List.of(extension),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "parking-session", "actor", 202).path("id").asText();
        String turn = submitParkingText(session, "G0_PARK_COMMAND");
        HostedParkedAction parked = awaitParkedTurn(session, turn);
        assertThat(parked.actionId()).startsWith("command_approval_");
        assertThat(workspace.resolve("park-proof.txt")).doesNotExist();

        replaceParkingHarness(session);
        allowParkedAction(session, parked, "run_shell_command");

        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            assertParkingTurnCompleted(session, turn);
            assertParkedActionIdentity(session, parked);
            assertThat(Files.readString(workspace.resolve("park-proof.txt"))).isEqualTo("once\n");
            JsonNode stage = HostedGateTestSupport.extensionRecord(jdbc, tenant, session, "tool_stage");
            assertThat(stage.at("/run/state").asText()).isEqualTo("settled");
        });
    }

    private Pin publishParkingExtension() throws Exception {
        Path source = Files.createDirectory(temporary.resolve("extension-source"));
        Files.writeString(source.resolve("qwen-extension.json"), "background-hook".equals(parkingSlice) ? """
                {"name":"park-fixture","version":"1.0.0",
                 "hooks":{"PreToolUse":[{"matcher":"run_shell_command","hooks":[
                   {"type":"command","command":"echo hook >> detach-hook-proof"}]}]}}
                """ : """
                {"name":"park-fixture","version":"1.0.0"}
                """);
        Path commands = Files.createDirectory(source.resolve("commands"));
        Files.writeString(commands.resolve("run.md"), """
                ---
                description: Run the parked fixture command
                ---
                !{printf 'once\\n' >> park-proof.txt}
                """);
        Path archive = temporary.resolve("parking-extension.tar.gz");
        ProcessBuilder archiveCommand = new ProcessBuilder("tar", "-czf", archive.toString(), "-C", source.toString(),
                "qwen-extension.json", "commands");
        archiveCommand.environment().put("COPYFILE_DISABLE", "1");
        Process tar = archiveCommand.start();
        try {
            assertThat(tar.waitFor(10, TimeUnit.SECONDS)).isTrue();
            assertThat(tar.exitValue()).isZero();
        } finally {
            if (tar.isAlive()) {
                tar.destroyForcibly();
                assertThat(tar.waitFor(10, TimeUnit.SECONDS)).isTrue();
            }
        }
        String digest;
        try (var input = Files.newInputStream(archive)) {
            digest = DigestUtils.sha256Hex(input);
        }
        String platform = "Linux".equals(System.getProperty("os.name")) ? "linux" : "darwin";
        Map<String, Object> scope = Map.of("tenantId", tenant, "workspaceId", "workspace-0",
                "actorKey", DigestUtils.sha256Hex("actor"));
        var envelope = new LinkedHashMap<String, Object>(scope);
        envelope.put("input", json.convertValue(new ImportMetadata("extension", new Target(platform, "any"), digest, 1, null),
                json.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
        var service = spring.getBean(ManagedExtensionPackageService.class);
        Map<String, byte[]> linkObjects = new ConcurrentHashMap<>();
        HttpServer linkServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        linkServer.createContext("/", exchange -> {
            try (exchange) {
                String key = exchange.getRequestURI().getRawPath().replaceFirst("^/", "");
                if ("GET".equals(exchange.getRequestMethod())) {
                    byte[] data = linkObjects.get(key);
                    if (data == null) {
                        exchange.sendResponseHeaders(404, -1);
                        return;
                    }
                    exchange.getResponseHeaders().set("Content-Type", "application/octet-stream");
                    exchange.sendResponseHeaders(200, data.length);
                    exchange.getResponseBody().write(data);
                } else if ("PUT".equals(exchange.getRequestMethod())) {
                    byte[] data = exchange.getRequestBody().readAllBytes();
                    linkObjects.put(key, data);
                    exchange.sendResponseHeaders(200, -1);
                } else {
                    exchange.sendResponseHeaders(405, -1);
                }
            }
        });
        linkServer.start();
        try {
            int linkPort = linkServer.getAddress().getPort();
            var linkStore = new com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore() {
                @Override
                public void putIfAbsent(String key, byte[] bytes) {
                    linkObjects.putIfAbsent(key, bytes);
                }

                @Override
                public URI presign(String key, String method, java.time.Instant expiresAt) {
                    return URI.create("http://127.0.0.1:" + linkPort + "/" + key);
                }

                @Override
                public java.io.InputStream open(String key) {
                    byte[] bytes = linkObjects.get(key);
                    if (bytes == null) {
                        throw new IllegalStateException("Missing staged object " + key);
                    }
                    return new java.io.ByteArrayInputStream(bytes);
                }

                @Override
                public java.io.InputStream openRange(String key, long offset, long length, Runnable guard) {
                    guard.run();
                    byte[] bytes = linkObjects.get(key);
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                }

                @Override
                public void deleteIfPresent(String key) {
                    linkObjects.remove(key);
                }

                @Override
                public void validateConfiguration() {
                }
            };
            ((com.alibaba.qwen.code.managedagent.harness.HarnessPoolConnector) HostedGateTestSupport
                    .connectorOwning(spring.getBean(HarnessConnector.class)))
                    .usePackagePreparationLinks(linkStore, 120_000L);
            spring.getBean(com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll.class)
                    .usePackagePreparationLinks(linkStore);
            try (var input = Files.newInputStream(archive);
                    var prepared = spring.getBean(HarnessConnector.class).preparePackage(envelope, input)) {
                JsonNode tree = json.valueToTree(prepared.descriptor());
                String preparedDigest = tree.path("packageDigest").asText();
                Manifest manifest = service.decodeManifest(Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(json.writeValueAsBytes(tree.get("manifest"))));
                var published = service.publish(tenant, "actor", "workspace-0", null,
                        preparedDigest, "parking-extension", manifest, prepared.archive());
                assertThat(published.state()).isEqualTo("settled");
                return new Pin(published.extensionId(), published.revision(), published.packageDigest(), null);
            }
        } finally {
            linkServer.stop(0);
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @Timeout(180)
    void v1DetachDrainsBackgroundShellAndReloadsHookOwnerOnMySql() throws Exception {
        Path workspace = bootParkingSlice("background-hook");
        Pin extension = publishParkingExtension();
        String session = request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(), "extensionPins", List.of(extension),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "detach-session", "actor", 202).path("id").asText();
        String turn = submitParkingText(session, "G0_PARK_BACKGROUND");
        Path hookProof = workspace.resolve("detach-hook-proof");
        Path started = workspace.resolve("park-background-started");
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            answerPendingStartAction(session);
            assertParkingTurnCompleted(session, turn);
            assertThat(started).exists();
            assertThat(Files.readAllLines(hookProof)).containsExactly("hook");
        });
        ProcessHandle child = ProcessHandle.of(Long.parseLong(Files.readString(started))).orElseThrow();
        assertThat(HostedProcessLiveness.running(child)).isTrue();
        String owner = jdbc.queryForObject("""
                SELECT runtime_session_id FROM ma_tool_execution
                WHERE harness_session_id = ? AND execution_call_id LIKE '%:process'
                    AND execution_state NOT IN ('SETTLED', 'ABANDONED')
                """, String.class, session);
        assertThat(owner).startsWith("extensions-components-");
        var connector = spring.getBean(HarnessConnector.class);
        var ref = attachment(connector, session);
        assertThat(ref).isNotNull();
        var client = (HostedHarnessClient) ReflectionTestUtils.getField(connectorHolding(connector, session), "client");
        assertThat(client.getStatus(ref).hasActivePrompt()).isFalse();

        client.detachSession(ref);
        assertThat(jdbc.queryForList("""
                SELECT reply_status FROM ma_harness_request
                WHERE tenant_id = ? AND session_id = ? AND method = 'POST' AND path = ?
                """, Integer.class, tenant, session, "/session/" + ref.getHarnessSessionId() + "/detach"))
                .as("first detach reply").containsExactly(204);
        assertThat(HostedProcessLiveness.running(child)).isFalse();
        assertThat(jdbc.queryForObject("""
                SELECT COUNT(*) FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?
                    AND runtime_session_id = ? AND session_state = 'READY' AND execution_storage_id IS NULL
                """, Integer.class, tenant, session, owner)).isEqualTo(1);

        connector.createOrLoad(tenant, session, true, true);
        String next = submitParkingText(session, PARK_INPUT);
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            answerPendingStartAction(session);
            assertParkingTurnCompleted(session, next);
            assertThat(Files.readAllLines(hookProof)).containsExactly("hook", "hook");
        });
        assertThat(jdbc.queryForList("""
                SELECT DISTINCT e.runtime_session_id FROM ma_tool_execution e
                JOIN ma_turn t ON t.session_id = e.harness_session_id AND t.prompt_id = e.turn_id
                WHERE t.tenant_id = ? AND t.session_id = ? AND t.turn_id = ?
                """, String.class, tenant, session, next)).containsExactly(owner);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @Timeout(120)
    void backgroundHoldAndApprovalSurviveParkingAndHarnessReplacementOnMySql() throws Exception {
        Path workspace = bootParkingSlice("background");
        String session = createParkingSession();
        String background = submitParkingText(session, "G0_PARK_BACKGROUND");
        allowStartAction(session);
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            assertThat(workspace.resolve("park-background-started")).as("%s", parkingToolResults()).exists();
            assertParkingTurnCompleted(session, background);
        });
        String turn = submitParkingText(session, PARK_INPUT);
        HostedParkedAction parked = awaitParkedTurn(session, turn);
        assertThat(jdbc.queryForObject("""
                SELECT wake_seal_background FROM ma_session_head
                WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                """, Integer.class, tenant, session)).isEqualTo(1);
        Path finished = workspace.resolve("park-background-finished");
        assertThat(finished).doesNotExist();

        decideParkedShellAfterReplacement(session, turn, workspace, parked);

        Files.createFile(workspace.resolve("park-background-release"));
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            assertThat(finished).exists();
            assertThat(Files.readString(finished)).isEqualTo("once\n");
            var run = HostedGateTestSupport.extensionRecord(jdbc, tenant, session, "child_run");
            assertThat(run.at("/run/state").asText()).isEqualTo("settled");
        });
    }

    @Test
    @Timeout(120)
    void childApprovalSurvivesParkingAndHarnessReplacementOnMySql() throws Exception {
        Path workspace = bootParkingSlice("child");
        String parent = createParkingSession();
        String parentTurn = submitParkingText(parent, "G0_PARK_PARENT");
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            answerPendingStartAction(parent);
            assertParkingTurnCompleted(parent, parentTurn);
        });
        var childId = new AtomicReference<String>();
        await().atMost(Duration.ofSeconds(20)).untilAsserted(() ->
                assertThat(jdbc.queryForList("""
                        SELECT session_id FROM ma_session WHERE tenant_id = ? AND parent_session_id = ?
                        """, String.class, tenant, parent)).as("%s", parkingToolResults())
                        .singleElement().satisfies(childId::set));
        String child = childId.get();
        String turn = await().atMost(Duration.ofSeconds(15)).until(() -> jdbc.queryForList("""
                SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?
                """, String.class, tenant, child), rows -> !rows.isEmpty()).getFirst();
        HostedParkedAction parked = awaitParkedTurn(child, turn);
        assertThat(jdbc.queryForMap("""
                SELECT wake_seal_parked_approval_revision FROM ma_session_head
                WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                """, tenant, child)).containsEntry("wake_seal_parked_approval_revision", null);

        decideParkedShellAfterReplacement(child, turn, workspace, parked);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @Timeout(120)
    void monitorApprovalSurvivesParkingAndHarnessReplacementOnMySql() throws Exception {
        wakeApprovalSurvivesParkingAndHarnessReplacementOnMySql("monitor");
    }

    @ParameterizedTest
    @ValueSource(strings = {"channel", "pr_event"})
    @Timeout(120)
    void wakeApprovalSurvivesParkingAndHarnessReplacementOnMySql(String source) throws Exception {
        Path workspace = bootParkingSlice(source);
        String session = createParkingSession();
        if ("monitor".equals(source)) {
            String start = submitParkingText(session, "G0_PARK_MONITOR");
            await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
                answerPendingStartAction(session);
                assertThat(workspace.resolve("park-monitor-started")).as("%s", parkingToolResults()).exists();
                assertParkingTurnCompleted(session, start);
            });
            Files.createFile(workspace.resolve("park-monitor-release"));
        } else {
            var connector = spring.getBean(HarnessConnector.class);
            HarnessClaimWait.awaiting(() -> connector.runChannelOperation(tenant, session, parkingChannelInput(source)));
        }

        AtomicReference<Map<String, Object>> parked = new AtomicReference<>();
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            var heads = jdbc.queryForList("""
                    SELECT writer_generation, wake_seal_parked_prompt_id, state, activation_phase,
                           wake_seal_parked_owner, wake_seal_revision, journal_revision, is_wake_pending
                    FROM ma_session_head
                    WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, tenant, session);
            assertThat(heads).hasSize(1);
            var head = heads.getFirst();
            assertThat(head).as("%s", parkingToolResults()).containsEntry("state", "SEALED")
                    .containsEntry("activation_phase", "released")
                    .containsEntry("wake_seal_parked_owner", "wake")
                    .containsEntry("is_wake_pending", true);
            assertThat(head.get("wake_seal_revision")).isEqualTo(head.get("journal_revision"));
            parked.set(head);
        });
        String prompt = parked.get().get("wake_seal_parked_prompt_id").toString();
        switch (source) {
            case "monitor" -> assertThat(prompt).contains(":notify:");
            case "channel", "pr_event" -> assertThat(prompt).isEqualTo(parkingWakeInputId(source));
            default -> throw new AssertionError(source);
        }
        assertThat(jdbc.queryForObject("""
                SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND prompt_id = ?
                """, Integer.class, tenant, session, prompt)).isZero();
        String actionId = jdbc.queryForObject("""
                SELECT action_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?
                  AND prompt_id = ? AND record_kind = 'ACTION' AND state = 'requested'
                """, String.class, tenant, session, prompt);
        var action = new HostedParkedAction(prompt, actionId, ((Number) parked.get().get("writer_generation")).longValue());
        Path effect = workspace.resolve("park-proof.txt");
        assertThat(effect).doesNotExist();

        replaceParkingHarness(session);
        allowParkedAction(session, action, "run_shell_command");

        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(effect).exists();
            assertThat(Files.readString(effect)).isEqualTo("once\n");
            assertParkedActionSettled(session, action);
            assertWakeTurnCompleted(session, prompt);
            if ("channel".equals(source)) {
                var delivery = HostedGateTestSupport.extensionRecord(jdbc, tenant, session, "channel_delivery");
                assertThat(delivery.path("sourceTurnId").asText()).isEqualTo(prompt);
            }
        });
    }

    private void assertWakeTurnCompleted(String session, String prompt) throws IOException {
        List<String> outcomes = new ArrayList<>();
        for (String records : jdbc.queryForList("""
                SELECT CONVERT(record_bytes USING utf8mb4) FROM ma_session_journal_tx
                WHERE tenant_id = ? AND session_id = ? AND record_bytes IS NOT NULL
                """, String.class, tenant, session)) {
            for (String line : records.lines().toList()) {
                JsonNode event = json.readTree(line).path("managedSession");
                if ("turn.settled".equals(event.path("kind").asText())
                        && prompt.equals(event.at("/payload/turnId").asText())) {
                    outcomes.add(event.at("/payload/outcome").asText());
                }
            }
        }
        assertThat(outcomes).containsExactly("completed");
    }

    private Path bootParkingSlice(String slice) throws Exception {
        parkingSlice = slice;
        parkedShellOutcome = "allow";
        shell = approvals = definitionApproval = shellLifecycleV2 = true;
        publicChildren = "child".equals(slice);
        if ("Linux".equals(System.getProperty("os.name"))
                && List.of("background", "background-hook", "monitor", "command-step").contains(slice)) {
            String delegated = System.getenv("QWEN_MANAGED_HOOK_CGROUP_ROOT");
            assertThat(delegated).as("Run Maven inside a delegated Linux cgroup v2 subtree").isNotBlank();
            hookRoot = Files.createDirectory(Path.of(delegated).resolve("parking-" + UUID.randomUUID()));
        }
        Path workspace = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        if (List.of("background", "background-hook", "monitor").contains(slice)) {
            Files.writeString(workspace.resolve("parking.cjs"), """
                    const fs = require('node:fs');
                    const source = process.argv[2];
                    fs.writeFileSync('park-' + source + '-started', String(process.pid));
                    const timer = setInterval(() => {
                      if (!fs.existsSync('park-' + source + '-release')) return;
                      clearInterval(timer);
                      if (source === 'monitor') console.log('G0_PARK_ACTION');
                      else fs.appendFileSync('park-background-finished', 'once\\n');
                    }, 100);
                    """);
        }
        return workspace;
    }

    private String createParkingSession() throws Exception {
        return request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "parking-session", "actor", 202).path("id").asText();
    }

    private String submitParkingText(String session, String text) throws Exception {
        return submitParkingInput(session, Map.of("type", "input_text", "text", text), text);
    }

    private String submitParkingInput(String session, Map<String, Object> input, String key) throws Exception {
        return request("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input", List.of(input)), key,
                "actor", 202).path("turn_id").asText();
    }

    private void assertParkingTurnCompleted(String session, String turn) {
        assertThat(modelFailure.get()).isNull();
        assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn)).isEqualTo("COMPLETED");
    }

    private void allowStartAction(String session) {
        await().atMost(Duration.ofSeconds(25)).untilAsserted(() ->
                assertThat(answerPendingStartAction(session)).isTrue());
    }

    private boolean answerPendingStartAction(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        for (JsonNode action : request("GET", route + "/actions", null, null, "actor", 200).path("data")) {
            String id = action.path("id").asText();
            if ("requested".equals(action.path("state").asText()) && answered.add(id)) {
                request("POST", route + "/actions/" + id + "/responses",
                        Map.of("kind", "permission", "option_id", "allow",
                                "input_revision", action.path("input_revision").asLong(),
                                "policy_revision", action.path("policy_revision").asText()), id, "actor", 202);
            }
        }
        return !answered.isEmpty();
    }

    private HostedParkedAction awaitParkedTurn(String session, String turn) {
        AtomicReference<HostedParkedAction> parked = new AtomicReference<>();
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            parked.set(HostedParkedAction.read(jdbc, tenant, session, turn));
        });
        return parked.get();
    }

    private void settleParkedShell(String session, String turn, Path workspace) throws Exception {
        decideParkedShellAfterReplacement(session, turn, workspace, awaitParkedTurn(session, turn));
    }

    private void decideParkedShellAfterReplacement(String session, String turn, Path workspace,
            HostedParkedAction parked) throws Exception {
        assertThat(workspace.resolve("park-proof.txt")).doesNotExist();
        replaceParkingHarness(session);
        allowParkedAction(session, parked, "run_shell_command");
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(jdbc.queryForList("""
                    SELECT turn_id, prompt_id, status FROM ma_turn
                    WHERE tenant_id = ? AND session_id = ? AND prompt_id = ?
                    """, tenant, session, parked.promptId())).singleElement().satisfies(row ->
                    assertThat(row).containsEntry("turn_id", turn).containsEntry("status", "COMPLETED"));
            assertThat(Files.readString(workspace.resolve("park-proof.txt"))).isEqualTo("once\n");
            assertParkedActionSettled(session, parked);
        });
    }

    private void assertParkedActionSettled(String session, HostedParkedAction parked) {
        assertParkedActionIdentity(session, parked);
        assertThat(jdbc.queryForObject("""
                SELECT COUNT(*) FROM ma_tool_execution
                WHERE harness_session_id = ? AND turn_id = ? AND execution_state = 'SETTLED'
                """, Integer.class, session, parked.promptId().getBytes(StandardCharsets.UTF_8))).isEqualTo(1);
    }

    private void assertParkedActionIdentity(String session, HostedParkedAction parked) {
        assertThat(jdbc.queryForObject("""
                SELECT writer_generation FROM ma_session_head
                WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                """, Long.class, tenant, session)).isGreaterThan(parked.writerGeneration());
        assertThat(jdbc.queryForList("""
                SELECT action_id, prompt_id, state FROM ma_session_record
                WHERE tenant_id = ? AND session_id = ? AND prompt_id = ? AND record_kind = 'ACTION'
                """, tenant, session, parked.promptId())).singleElement().satisfies(row -> {
                    assertThat(row).containsEntry("action_id", parked.actionId()).containsEntry("prompt_id", parked.promptId());
                    assertThat(row.get("state")).isNotNull().isNotEqualTo("requested");
                });
    }

    private void allowParkedAction(String session, HostedParkedAction parked, String toolName) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        String actionRoute = route + "/actions/" + parked.actionId();
        JsonNode action = request("GET", actionRoute, null, null, "actor", 200);
        assertThat(action.path("tool_name").asText()).isEqualTo(toolName);
        var decision = parked.response(action, "allow");
        String operation = request("POST", actionRoute + "/responses", decision, "park-decision", "actor", 202)
                .path("id").asText();
        await().atMost(Duration.ofSeconds(40)).untilAsserted(() ->
                assertThat(request("GET", route + "/operations/" + operation, null, null, "actor", 200)
                        .at("/action_resolution/outcome").asText()).isEqualTo("decided"));
    }

    private void replaceParkingHarness(String session) throws Exception {
        awaitParkedPlacementRelease(session);
        long oldPid = harness.pid();
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        startHarness(Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath(), port);
        assertThat(harness.pid()).isNotEqualTo(oldPid);
    }

    private void awaitParkedPlacementRelease(String session) {
        var placements = spring.getBean(HarnessPlacementStore.class);
        // The park marker and wake seal precede the durable placement release.
        await().atMost(Duration.ofSeconds(15)).untilAsserted(() ->
                assertThat(placements.get(tenant, session).state()).isEqualTo("RELEASED"));
    }

    private Map<String, Object> parkingChannelInput(String source) {
        var body = new java.util.LinkedHashMap<String, Object>();
        body.put("operationId", UUID.randomUUID().toString());
        body.put("text", PARK_INPUT);
        if ("pr_event".equals(source)) {
            body.put("kind", "submit_pr_event_input");
            body.put("inputId", parkingWakeInputId(source));
            body.put("owner", "Fixture");
            body.put("repo", "Fixture");
            body.put("prNumber", 7);
            body.put("transition", "ci_failure");
            body.put("headSha", "a".repeat(40));
            body.put("episode", 1);
            body.put("evidence", "The fixture build failed.");
        } else {
            body.put("kind", "submit_input");
            body.put("inputId", parkingWakeInputId(source));
            body.put("channelInstanceId", "mail-1");
            body.put("accountId", "agent@example.com");
            body.put("accountGeneration", 1);
            body.put("platformEventId", "1700:90");
            body.put("semanticRevision", 1);
            body.put("senderId", "alice@example.com");
            body.put("chatId", "alice@example.com");
            body.put("threadId", "thread-1");
            body.put("subject", "Notes");
            body.put("attachments", List.of());
            body.put("replyContext", Map.of("parent", "<a@example.com>", "references", List.of()));
            body.put("scope", Map.of("kind", "chat_thread", "chatId", "alice@example.com", "threadId", "thread-1"));
            body.put("policy", Map.of("adapter", "email", "senderPolicy", "allowlist",
                    "allowedSenders", List.of("alice@example.com"), "dispatchMode", "followup"));
        }
        return body;
    }

    private String parkingWakeInputId(String source) {
        if ("pr_event".equals(source)) {
            return PrWatchOperations.prWatchInputId(tenant, "mail-1", "Fixture", "Fixture",
                    7, "ci_failure", "a".repeat(40), 1);
        }
        return "chin-" + ChannelRouteRepository.routeKey(
                tenant, "mail-1", 1, "1700:90", 1);
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny"})
    @Timeout(120)
    void healthyPoolHandsParkedShellActionToSuccessorBeforeLeaseExpiryOnMySql(String outcome) throws Exception {
        pullQuestion = true;
        initialClaimsByA = true;
        shellApprovalSettlesAfterParking(outcome, true, true);
    }

    private void handClaimsToSuccessor() throws InterruptedException {
        var acknowledged = new CountDownLatch(1);
        predecessorPollWithoutSlots = acknowledged;
        initialClaimsByA = false;
        // Let A's previous poll with free slots finish before creating new claim demand.
        assertThat(acknowledged.await(10, TimeUnit.SECONDS))
                .as("Java answered A's poll with no free slots").isTrue();
        predecessorPollWithoutSlots = null;
    }

    @Test
    @Timeout(150)
    void parkedToolApprovalEmitsParkMarkerAndResumesOnReplicaWithEventIngestOnMySql() throws Exception {
        runParkingParity();
    }

    private List<JsonNode> runParkingParity() throws Exception {
        parkingStore = new HostedLifecycleRelay();
        parkingStore.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                if (request.path().endsWith("/events:ingest") && "parked".equals(json.readTree(request.body()).path("end").asText())) {
                    assertThat(status).as("parked marker accepted by the Store").isEqualTo(200);
                    parkMarkers.incrementAndGet();
                }
                return true;
            }
        });
        return shellApprovalSettlesAfterParking("allow", false, false);
    }

    private List<JsonNode> shellApprovalSettlesAfterParking(String outcome, boolean children, boolean publication) throws Exception {
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        parkedShellOutcome = outcome;
        shell = true;
        approvals = true;
        definitionApproval = true;
        publicChildren = children;
        shellLifecycleV2 = publication;
        List<Path> roots = boot();
        register("workspace-0", "storage-0");
        String session = request("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(),
                        "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                "parked-shell", "actor", 202).path("id").asText();
        String route = "/v1/agents/sessions/" + session;
        assertThat(request("GET", route, null, null, "actor", 200)
                .at("/capabilities/child_agents").asBoolean()).isEqualTo(children);
        assertThat(jdbc.queryForObject("SELECT public_child_agents_version FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Integer.class, tenant, session))
                .isEqualTo(children ? 1 : 0);
        String turn = request("POST", route + "/events",
                Map.of("type", "agent.session.input.message",
                        "input", List.of(Map.of("type", "input_text", "text", "G0_SHELL"))),
                "parked-shell-turn", "actor", 202).path("turn_id").asText();
        var parkedAction = new AtomicReference<HostedParkedAction>();
        await().atMost(Duration.ofSeconds(35))
                .failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture failed", modelFailure.get());
                    }
                }).untilAsserted(() -> parkedAction.set(HostedParkedAction.read(jdbc, tenant, session, turn)));
        HostedParkedAction parked = parkedAction.get();
        Path proof = roots.getFirst().resolve("child/shell-proof.txt");
        assertThat(proof).doesNotExist();
        assertThat(modelRequests).hasSize(1);

        int brokerPort = port;
        HarnessPlacementStore placements = pullQuestion ? spring.getBean(HarnessPlacementStore.class) : null;
        HarnessPlacementStore.Placement original = placements == null ? null : placements.get(tenant, session);
        long oldLease = 0;
        awaitParkedPlacementRelease(session);
        if (placements != null) {
            assertThat(original).isNotNull();
            assertThat(original.instanceId()).isEqualTo("pool-a");
            oldLease = jdbc.queryForObject("""
                    SELECT writer_lease_until FROM ma_session_head
                    WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, Long.class, tenant, session);
            assertThat(oldLease).isGreaterThan(System.currentTimeMillis());
            assertPoolMembersAccepting();
            handClaimsToSuccessor();
        } else {
            long oldPid = harness.pid();
            harness.destroyForcibly();
            assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
            Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
            if (children && "allow".equals(outcome)) {
                spring.close();
                restarted = true;
                startSpring(cli, roots);
                assertThat(HostedParkedAction.read(jdbc, tenant, session, turn)).isEqualTo(parked);
            }
            startHarness(cli, brokerPort);
            awaitHarnessContract(spring);
            assertThat(harness.pid()).isNotEqualTo(oldPid);
        }

        int decisionPort = port;
        if (parkingStore != null) {
            assertThat(parkMarkers).hasValue(1);
            decisionPort = startParkingReplica(roots);
            parkingStore.backend(URI.create("http://127.0.0.1:" + decisionPort));
            int replicaHealthPort = decisionPort;
            await().atMost(Duration.ofSeconds(30)).ignoreExceptions().until(() -> http.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + replicaHealthPort + "/actuator/health"))
                            .timeout(Duration.ofSeconds(3)).GET().build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode() == 200);
        }
        final int actionPort = decisionPort;
        String actionRoute = route + "/actions/" + parked.actionId();
        switch (outcome) {
            case "allow", "deny" -> {
                JsonNode action = request(actionPort, "GET", actionRoute, null, null, "actor", 200);
                assertThat(action.path("tool_name").asText()).isEqualTo("run_shell_command");
                var decision = parked.response(action, outcome);
                String operation = request(actionPort, "POST", actionRoute + "/responses", decision, "decision", "actor", 202)
                        .path("id").asText();
                if (placements != null) {
                    await().atMost(Duration.ofSeconds(20)).untilAsserted(() -> {
                        var successor = placements.get(tenant, session);
                        assertThat(successor.instanceId()).isEqualTo("pool-b");
                        assertThat(successor.epoch()).isEqualTo(original.epoch() + 1);
                    });
                    assertThat(oldLease).isGreaterThan(System.currentTimeMillis());
                }
                assertThat(request(actionPort, "POST", actionRoute + "/responses", decision, "decision", "actor", 202)
                        .path("id").asText()).isEqualTo(operation);
                await().atMost(Duration.ofSeconds(40)).untilAsserted(() ->
                        assertThat(request(actionPort, "GET", route + "/operations/" + operation, null, null, "actor", 200)
                                .at("/action_resolution/outcome").asText()).isEqualTo("decided"));
            }
            case "mode-change" -> request("POST", "/api/agent/web-shell/v1/session-approval/change",
                    Map.of("sessionId", session, "idempotencyKey", "parked-yolo",
                            "approvalMode", "yolo", "expectedRevision", 0), null, "actor", 200);
            case "cancel" -> request("POST", route + "/events",
                    Map.of("type", "agent.session.cancel", "turn_id", turn), "cancel", "actor", 202);
            case "expiry" -> {
                // The dispatch scan picks up the sealed Turn when the Action expires.
            }
            default -> throw new AssertionError(outcome);
        }
        boolean cancelled = List.of("cancel", "expiry").contains(outcome);
        try {
            await().atMost(Duration.ofSeconds(55)).untilAsserted(() ->
                    parked.assertSettled(jdbc, tenant, session, turn,
                            cancelled ? "CANCELLED" : "COMPLETED", cancelled ? "turn.cancelled" : "turn.completed"));
        } catch (org.awaitility.core.ConditionTimeoutException timeout) {
            if (placements != null) {
                recoveryCheckpoint(outcome, "shell approval settlement timed out", session, turn);
                var executions = jdbc.queryForList("SELECT execution_state FROM ma_tool_execution"
                        + " WHERE harness_session_id = ? AND turn_id = ?", String.class,
                        session, parked.promptId().getBytes(StandardCharsets.UTF_8));
                var failure = new AssertionError("Parked Shell settlement timed out; model requests="
                        + modelRequests.size() + ", shell proof=" + Files.exists(proof) + ", executions=" + executions
                        + "\nSuccessor log:\n" + StringUtils.right(Files.readString(temporary.resolve("pool-b.log")), 8000), timeout);
                if (modelFailure.get() != null) {
                    failure.addSuppressed(modelFailure.get());
                }
                throw failure;
            }
            throw timeout;
        }
        if (List.of("allow", "mode-change").contains(outcome)) {
            assertThat(Files.readString(proof)).isEqualTo("once\n");
            assertThat(jdbc.queryForObject("""
                    SELECT COUNT(*) FROM ma_tool_execution
                    WHERE harness_session_id = ? AND turn_id = ? AND execution_state = 'SETTLED'
                    """, Integer.class, session, parked.promptId().getBytes(StandardCharsets.UTF_8))).isEqualTo(1);
        } else {
            assertThat(proof).doesNotExist();
            if ("deny".equals(outcome)) {
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                        + " WHERE harness_session_id = ? AND turn_id = ?", Integer.class,
                        session, parked.promptId().getBytes(StandardCharsets.UTF_8))).isZero();
            }
        }
        if ("expiry".equals(outcome)) {
            assertThat(jdbc.queryForObject("SELECT state FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND action_id = ?", String.class, tenant, session, parked.actionId()))
                    .isEqualTo("expired");
        }
        assertThat(modelFailure.get()).isNull();
        assertThat(modelRequests).hasSize(cancelled ? 1 : 2);
        if (placements != null) {
            assertPoolMembersAccepting();
        }
        if (parkingStore == null) {
            return List.of();
        }
        assertThat(parkingStore.failure()).isNull();
        assertThat(parkingReplica.isAlive()).isTrue();
        var events = request(actionPort, "GET", route + "/events", null, null, "actor", 200).path("data");
        assertThat(events.valueStream().filter(event -> "item.tool_call.updated".equals(event.path("type").asText())).toList())
                .isNotEmpty();
        return HostedGateTestSupport.comparablePublicEvents(events.valueStream().toList());
    }

    private int startParkingReplica(List<Path> roots) throws Exception {
        Path ready = temporary.resolve("parking-replica-ready.json");
        Path log = temporary.resolve("parking-replica.log");
        Path config = temporary.resolve("parking-replica.json");
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        var properties = new LinkedHashMap<String, String>();
        for (String argument : controlPlaneArguments(cli, roots, 0, temporary.resolve("broker"), null)) {
            int separator = argument.indexOf('=');
            properties.put(argument.substring(2, separator), argument.substring(separator + 1));
        }
        Files.createFile(config, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        json.writeValue(config.toFile(), Map.of("tenant", tenant, "properties", properties,
                "ready", ready.toString(), "objects", temporary.resolve("unused-replica-objects").toString()));
        parkingReplica = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp",
                System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                HostedShellLifecycleFixtureMain.class.getName(), config.toString())
                .redirectErrorStream(true).redirectOutput(log.toFile()).start();
        await().atMost(Duration.ofSeconds(30)).until(() -> Files.exists(ready) || !parkingReplica.isAlive());
        assertThat(parkingReplica.isAlive()).as("second Java: %s", Files.readString(log)).isTrue();
        JsonNode address = json.readTree(Files.readString(ready));
        assertThat(address.path("pid").asLong()).isEqualTo(parkingReplica.pid()).isNotEqualTo(ProcessHandle.current().pid());
        return address.path("port").asInt();
    }

    private String harnessPlace(String instanceId) {
        if (rolling) {
            return instanceId + (rollingUpgraded.contains(instanceId) ? "-upgraded" : "");
        }
        return "pool-b".equals(instanceId) ? instanceId : null;
    }

    private Path harnessHealthFile(String instanceId) {
        String place = harnessPlace(instanceId);
        return temporary.resolve(place == null ? "runtime" : place + "-runtime")
                .resolve("hosted-harness-health.json");
    }

    private void assertPoolMembersAccepting() {
        assertThat(harness.isAlive()).isTrue();
        assertThat(poolSuccessor.isAlive()).isTrue();
        assertThat(harness.pid()).isNotEqualTo(poolSuccessor.pid());
        assertPoolMemberAccepting("pool-a");
        assertPoolMemberAccepting("pool-b");
    }

    private void assertPoolMemberAccepting(String instanceId) {
        JsonNode health = HostedGateTestSupport.readHarnessHealth(harnessHealthFile(instanceId));
        assertThat(health).as("%s health file", instanceId).isNotNull();
        assertThat(health.path("instanceId").asText()).isEqualTo(instanceId);
        assertThat(health.path("state").asText()).isEqualTo("ACCEPTING");
    }

    private void deleteShellAndAwaitCollection(String session, String workspace, boolean web, Path marker) throws Exception {
        var publications = jdbc.queryForList("SELECT publication_id FROM ma_output_capture"
                + " WHERE tenant_id = ? AND session_id = ? AND capture_bytes = 1048576", String.class, tenant, session);
        assertThat(publications).hasSize(1);
        var output = jdbc.queryForList("SELECT o.capture_object_key AS object_key, o.byte_length, o.sha256,"
                + " o.capture_state AS state, o.slot_key FROM ma_resource o JOIN ma_output_capture p"
                + " ON p.scope_ref = o.scope_ref AND p.publication_id = o.publication_id"
                + " WHERE p.tenant_id = ? AND p.session_id = ? AND o.capture_object_key IS NOT NULL", tenant, session);
        assertThat(output).as("the public Shell captured real stdout before deletion").isNotEmpty();
        boolean stdout = false;
        for (var object : output) {
            assertThat(object.get("state")).isEqualTo("VERIFIED");
            byte[] bytes = publicationObjects.get(object.get("object_key").toString());
            assertThat(bytes).hasSize(((Number) object.get("byte_length")).intValue());
            assertThat(java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes)))
                    .isEqualTo(object.get("sha256"));
            stdout |= object.get("slot_key").toString().startsWith("segment:stdout:")
                    && new String(bytes, StandardCharsets.UTF_8).contains("G0_SHELL_STDOUT");
        }
        assertThat(stdout).isTrue();
        String companion = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", workspace, "cwd_relative", "child")),
                "companion-" + workspace, "actor", 202).path("id").asText();
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, companion)).isEqualTo("ACTIVE"));
        JsonNode admitted = web ? request("POST", "/api/agent/web-shell/v1/sessions/delete",
                Map.of("sessionId", session, "idempotencyKey", "l4-delete"), "l4-delete", "actor", 202)
                : request("DELETE", "/v1/agents/sessions/" + session, null, "l4-delete", "actor", 202);
        String operation = admitted.path(web ? "operationId" : "id").asText();
        await().atMost(Duration.ofSeconds(45)).untilAsserted(() -> assertThat(request("GET",
                "/v1/agents/sessions/" + session + "/operations/" + operation, null, null, "actor", 200)
                .path("status").asText()).isEqualTo("completed"));
        assertThat(jdbc.queryForObject("SELECT lifecycle_protocol_version FROM ma_operation"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?", Integer.class, tenant, session, operation)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(1);
        await().atMost(Duration.ofSeconds(90)).untilAsserted(() -> {
            var ledgers = jdbc.queryForList("SELECT completed_at AS collected_at, CAST(JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.collectedBytes')) AS UNSIGNED) AS collected_bytes FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                    + " AND tenant_id = ? AND session_id = ?", tenant, session);
            assertThat(ledgers).hasSize(1);
            var collected = ledgers.getFirst();
            assertThat(collected.get("collected_at")).isNotNull();
            var publication = jdbc.queryForMap("SELECT retention_state, collected_at FROM ma_output_capture"
                    + " WHERE tenant_id = ? AND session_id = ? AND publication_id = ?", tenant, session, publications.getFirst());
            assertThat(publication.get("retention_state")).isEqualTo("COLLECTED");
            assertThat(publication.get("collected_at")).isNotNull();
            for (var object : output) {
                assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE capture_object_key = ?",
                        String.class, object.get("object_key"))).isEqualTo("COLLECTED");
                assertThat(publicationObjects).doesNotContainKey(object.get("object_key").toString());
            }
        });
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, companion)).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, companion)).isZero();
        assertThat(Files.readString(marker)).isEqualTo("once\n");
    }

    @ParameterizedTest
    @ValueSource(strings = {"receipt-failure", "receipt-reply"})
    @Timeout(150)
    void publicShellReceiptFaultsNeverRepeatEffects(String fault) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Public FG6f requires real MySQL").startsWith("jdbc:mysql:");
        shell = true;
        approvals = true;
        shellFault = fault;
        Path directory = boot().getFirst().resolve("child");
        register("workspace-0", "storage-0");
        Files.writeString(directory.resolve("proof.txt"), "x");
        var body = Map.of("agent_id", "qwen-code", "input", List.of(), "workspace",
                Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        String session = request("POST", "/v1/agents/sessions", body, "fault-create", "actor", 202).path("id").asText();
        faultSession = Map.of("sessionId", session, "workspaceId", "workspace-0", "directory", directory.toString(), "fault", fault);
        shellProbe = new HostedShellOutputProbe(jdbc, tenant, List.of(faultSession),
                spring.getBean(EmbeddedRuntimeBroker.class), storeRelay);
        String trigger = "public_shell_" + UUID.randomUUID().toString().replace("-", "");
        if ("receipt-failure".equals(fault)) {
            assertThat(tenant).matches("[0-9a-f-]{36}");
            assertThat(session).matches("[0-9a-f-]{36}");
            jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON ma_session_journal_tx FOR EACH ROW BEGIN IF"
                    + " NEW.tenant_id = '" + tenant + "' AND NEW.session_id = '" + session + "'"
                    + " AND NEW.operation = 'recordToolResult'"
                    + " AND LOCATE('\"kind\":\"tool.receipt\"', CONVERT(NEW.record_bytes USING utf8mb4)) > 0"
                    + " THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'PUBLIC_FG6F_receipt-failure'; END IF; END");
        }
        try {
            var input = List.of(Map.of("type", "input_text", "text", "G0_SHELL_FAULT"));
            String turn = request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message", "input", input),
                    "fault-turn", "actor", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(60)).failFast(() -> {
                if (modelFailure.get() != null) {
                    throw new AssertionError("Fault fixture failed", modelFailure.get());
                }
            }).untilAsserted(() -> {
                answerActions(session, false);
                assertThat(receiptRequests).hasSize(3);
                assertThat(jdbc.queryForList("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ?",
                        String.class, session)).containsExactly("UNKNOWN");
            });
            var connector = spring.getBean(HarnessConnector.class);
            var attached = attachment(connector, session);
            assertThat(attached).as("Spring's attachment to %s", session).isNotNull();
            var client = (HostedHarnessClient) ReflectionTestUtils.getField(
                    connectorHolding(connector, session), "client");
            // Wait for the producer's prompt to stop after the receipt and restore faults.
            await().atMost(Duration.ofSeconds(45)).failFast(() -> {
                if (modelFailure.get() != null) {
                    throw new AssertionError("Fault fixture failed", modelFailure.get());
                }
            }).untilAsserted(() -> {
                var status = client.getStatus(attached);
                assertThat(status.hasActivePrompt()).isFalse();
                assertThat(status.getRaw().get("recoveryBlocked")).isEqualTo(true);
                assertThat(validatedReceiptResponses.get()).isEqualTo(3);
                assertThat(receiptRestoreRefusals.get()).isPositive();
            });
            assertThat(receiptRequests).hasSize(3);
            assertThat(answered).hasSize(1);
            assertThat(modelRequests).hasSize(1);
            assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session WHERE session_id = ?",
                    String.class, session)).isEqualTo("hosted-workspace-shell/1");
            assertThat(jdbc.queryForObject("SELECT approval_mode FROM ma_session WHERE session_id = ?",
                    String.class, session)).isEqualTo("default");
            var original = json.readTree(receiptRequests.getFirst());
            for (byte[] retry : receiptRequests) {
                assertThat(retry).isEqualTo(receiptRequests.getFirst());
            }
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ?"
                    + " AND session_id = ? AND transaction_id = ?", Integer.class, tenant, session,
                    original.path("transactionId").asText())).isEqualTo("receipt-reply".equals(fault) ? 1 : 0);
            assertThat(jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                    String.class, session, turn)).isEqualTo(jdbc.queryForObject(
                            "SELECT turn_id FROM ma_tool_execution WHERE harness_session_id = ?", String.class, session));
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message", "input", input),
                    "fault-turn", "actor", 202).path("turn_id").asText()).isEqualTo(turn);
            shellProbe.assertPublicFault(faultSession);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE session_id = ?", Integer.class, session)).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?", String.class, session)).isNotEqualTo("COMPLETED");
            assertThat(decoy.resolve("proof.txt")).doesNotExist();
            assertThat(modelFailure.get()).isNull();
            assertThat(receiptRequests).hasSize(3);
            System.out.println("PUBLIC_FG6F " + fault + " session=" + session + " turn=" + turn
                    + " receiptAttempts=" + receiptRequests.size() + " effect=once");
        } finally {
            if ("receipt-failure".equals(fault)) {
                jdbc.execute("DROP TRIGGER " + trigger);
            }
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @EnabledOnOs(OS.LINUX)
    @Timeout(300)
    void durableCloseStopsOriginalWorkersAndRetainsHistoryAndFiles(boolean crash) throws Exception {
        filesLifecycleV2 = true;
        runDurableClose(crash);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @Timeout(150)
    void shellProfileClosesAfterNativeFileToolsOnBothSurfaces() throws Exception {
        shell = true;
        approvals = true;
        shellLifecycleV2 = true;
        runDurableClose(false);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?"
                + " AND tool_profile = 'hosted-workspace-shell/1' AND status = 'CLOSED'", Integer.class, tenant)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION' AND tenant_id = ?",
                Integer.class, tenant)).isZero();
    }

    private void runDurableClose(boolean crash) throws Exception {
        durableClose = true;
        runFiles();
        List<String> sessions = jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ?"
                + " ORDER BY workspace_id", String.class, tenant);
        assertThat(sessions).hasSize(2);
        for (int index = 0; index < sessions.size(); index++) {
            String session = sessions.get(index);
            String binding = jdbc.queryForObject("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ?"
                    + " AND isolation_key = ?", String.class, tenant, session);
            JsonNode handle = json.readTree(jdbc.queryForObject("SELECT resource_handle_json FROM ma_runtime_binding"
                    + " WHERE binding_id = ?", String.class, binding));
            Path registration = temporary.resolve("broker").resolve(handle.path("resourceId").asText() + ".json");
            long pid = json.readTree(Files.readString(registration)).path("pid").asLong();
            var worker = ProcessHandle.of(pid).orElseThrow();
            assertThat(worker.isAlive()).isTrue();
            if (crash) {
                worker.destroyForcibly();
                worker.onExit().get(5, TimeUnit.SECONDS);
                if (index == 1) {
                    // Re-attesting the killed worker is the deterministic fence that
                    // leaves this binding LOST before the close; bound the refusal so a
                    // stalled provisioning chain fails the case instead of hanging it.
                    var broker = spring.getBean(EmbeddedRuntimeBroker.class);
                    assertThatThrownBy(() -> broker.warm(session).toCompletableFuture().get(30, TimeUnit.SECONDS))
                            .isInstanceOf(ExecutionException.class)
                            .hasCauseInstanceOf(RuntimeBrokerException.class)
                            .satisfies(error -> assertThat(((RuntimeBrokerException) error.getCause()).getCode())
                                    .isEqualTo("runtime_provision_failed"));
                    // The lost generation must still settle a Turn posted to it FAILED on
                    // the bounded pre-admission retry budget, never leave it non-terminal
                    // (docs/design/2026-11-20-managed-lost-runtime-turn-settlement.md §4).
                    String failedTurn = request("POST", "/v1/agents/sessions/" + session + "/events",
                            Map.of("type", "agent.session.input.message", "input",
                                    List.of(Map.of("type", "input_text", "text", "G0_AGAIN"))),
                            "after-crash", "actor", 202).path("turn_id").asText();
                    // The lost generation settles this Turn on the ordinary bounded
                    // pre-admission retry budget (5 retries, 1s doubling backoff capped
                    // at 1m = 31s of backoff plus the attempts and scan ticks), not on
                    // the Harness load timeout; 180s leaves room over that budget
                    // (docs/design/2026-11-20-managed-lost-runtime-turn-settlement.md §4).
                    await().atMost(Duration.ofSeconds(180)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                            "SELECT status FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                            String.class, session, failedTurn)).isEqualTo("FAILED"));
                }
                assertThat(jdbc.queryForObject("SELECT binding_state FROM ma_runtime_binding WHERE binding_id = ?",
                        String.class, binding)).isEqualTo(index == 0 ? "READY" : "LOST");
            }
            var retained = jdbc.queryForList("SELECT resource_id, sha256 FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? ORDER BY resource_id", tenant, session);
            assertThat(retained).isNotEmpty();
            assertThat(request("GET", "/v1/agents/sessions/" + session, null, null, "actor", 200)
                    .path("capabilities").path("session_close").asBoolean()).isTrue();
            boolean webShell = index == 1;
            String route = webShell ? "/api/agent/web-shell/v1/sessions/close" : "/v1/agents/sessions/" + session + "/close";
            Map<String, Object> body = webShell ? Map.of("sessionId", session, "idempotencyKey", "close") : null;
            JsonNode admitted = request("POST", route, body, "close", "actor", 202);
            String operation = admitted.path(webShell ? "operationId" : "id").asText();
            await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                    assertThat(request("GET", "/v1/agents/sessions/" + session + "/operations/" + operation,
                            null, null, "actor", 200).path("status").asText()).isEqualTo("completed"));
            assertThat(worker.isAlive()).isFalse();
            assertThat(json.readTree(Files.readString(registration)).path("state").asText()).isEqualTo("RETIRED");
            assertThat(jdbc.queryForObject("SELECT drain_receipt_json FROM ma_runtime_binding WHERE binding_id = ?",
                    String.class, binding)).isNotBlank();
            assertThat(jdbc.queryForObject("SELECT binding_state FROM ma_runtime_binding WHERE binding_id = ?",
                    String.class, binding)).isEqualTo("RELEASED");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?"
                    + " AND session_state NOT IN ('RELEASED', 'FAILED')", Integer.class, binding)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?"
                    + " AND execution_storage_id IS NOT NULL", Integer.class, binding)).isZero();
            assertThat(jdbc.queryForList("SELECT resource_id, sha256 FROM ma_resource WHERE tenant_id = ?"
                    + " AND session_id = ? ORDER BY resource_id", tenant, session)).containsAll(retained);
            assertThat(request("GET", "/v1/agents/sessions/" + session + "/events", null, null, "actor", 200).toString())
                    .contains("G0_DONE");
            assertThat(Files.readString(temporary.resolve(index == 0 ? "workspace-a" : "workspace-b")
                    .resolve("child/proof.txt"))).isEqualTo("after");
            assertThat(request("POST", route, body, "close", "actor", 202)
                    .path(webShell ? "operationId" : "id").asText()).isEqualTo(operation);
            if (crash) {
                String nextSession = request("POST", "/v1/agents/sessions",
                        Map.of("agent_id", "qwen-code", "input", List.of(Map.of("type", "input_text", "text", "G0_FILES")),
                                "workspace", Map.of("workspace_id", "workspace-" + index, "cwd_relative", "child")),
                        "after-close-" + index, "actor", 202).path("id").asText();
                await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                        "SELECT status FROM ma_turn WHERE session_id = ?", String.class, nextSession))
                        .isEqualTo("COMPLETED"));
                assertThat(Files.readString(temporary.resolve(index == 0 ? "workspace-a" : "workspace-b")
                        .resolve("child/proof.txt"))).isEqualTo("after");
            }
        }
    }

    @Test
    @Timeout(480)
    void legacyWorkspaceCwdOperationsSettleAndPivotLaterTurns() throws Exception {
        List<Path> roots = boot();
        Files.createDirectory(roots.get(0).resolve("child2"));
        register("workspace-0", "storage-0");
        Map<String, Object> creation = Map.of("agent_id", "qwen-code",
                "input", List.of(Map.of("type", "input_text", "text", "G0_FILES")),
                "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        String session = request("POST", "/v1/agents/sessions", creation,
                "legacy-cwd-create", "actor", 202).path("id").asText();
        awaitTurn(session, null, "child", roots.get(0));
        // A durable Turn result can precede the Runtime's confirmed release.
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() ->
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session"
                        + " WHERE tenant_id = ? AND harness_session_id = ?"
                        + " AND session_state <> 'RELEASED'", Integer.class, tenant, session)).isZero());
        var store = spring.getBean(com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore.class);
        String operation = LegacyCwdOperations.seed(jdbc, store, tenant, session, "actor", "actor-digest",
                "legacy-cwd", "digest", "child2", 1).operation().operationId();
        await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> {
            JsonNode polled = request("GET", "/v1/agents/sessions/" + session + "/operations/" + operation,
                    null, null, "actor", 200);
            assertThat(polled.path("status").asText()).isEqualTo("completed");
            assertThat(polled.path("result_context_revision").asLong()).isEqualTo(2);
        });
        JsonNode web = request("POST", "/api/agent/web-shell/v1/operations/query",
                Map.of("sessionId", session, "operationId", operation), null, "actor", 200);
        assertThat(web.path("status").asText()).isEqualTo("completed");
        assertThat(web.path("resultContextRevision").asLong()).isEqualTo(2);
        JsonNode events = request("GET", "/v1/agents/sessions/" + session + "/events",
                null, null, "actor", 200);
        long changed = 0;
        for (JsonNode event : events.path("data")) {
            if ("session.context.changed".equals(event.path("type").asText())) {
                changed++;
            }
        }
        assertThat(changed).isEqualTo(1);
        Files.writeString(roots.get(0).resolve("child/proof.txt"), "sentinel");
        String laterTurn = request("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input",
                        List.of(Map.of("type", "input_text", "text", "G0_FILES"))),
                "legacy-cwd-later-turn", "actor", 202).path("turn_id").asText();
        awaitTurn(session, laterTurn, "child2", roots.get(0));
        assertThat(Files.readString(roots.get(0).resolve("child2/proof.txt"))).isEqualTo("after");
        assertThat(Files.readString(roots.get(0).resolve("child/proof.txt"))).isEqualTo("sentinel");
        assertThat(roots.get(0).resolve("proof.txt")).doesNotExist();
    }

    private static void assertRefusal(JsonNode refusal, String code) {
        assertThat(refusal.path("error").path("code").asText())
                .isEqualTo(code);
    }

    // Waits a Turn out to COMPLETED with the same diagnostics the sibling
    // flows dump on failure, and pins the directory it was supposed to
    // write in — the pivot evidence for the later Turn.
    private void awaitTurn(String session, String turnId, String cwd,
            Path workspaceRoot) throws Exception {
        await().atMost(Duration.ofSeconds(35)).failFast(() -> {
            if ("FAILED".equals(turnStatus(session, turnId))) {
                throw new AssertionError(String.format("Turn failed. Turn:"
                        + " %s; events: %s; model requests: %s; Harness: %s",
                        jdbc.queryForList("SELECT status, error_code FROM"
                                + " ma_turn WHERE session_id = ?",
                                session),
                        jdbc.queryForList("SELECT event_type, data_json FROM"
                                + " ma_public_event WHERE session_id = ?",
                                session), modelRequests.size(),
                        Files.readString(
                                temporary.resolve("harness.log"))));
            }
        }).untilAsserted(() -> {
            assertThat(modelFailure.get()).isNull();
            assertThat(turnStatus(session, turnId))
                    .isEqualTo("COMPLETED");
        });
        assertThat(workspaceRoot.resolve(cwd).resolve("proof.txt"))
                .exists();
    }

    private String turnStatus(String session, String turnId) {
        if (turnId == null) {
            return jdbc.queryForObject("SELECT status FROM"
                    + " ma_turn WHERE session_id = ?",
                    String.class, session);
        }
        return jdbc.queryForObject("SELECT status FROM ma_turn"
                + " WHERE session_id = ? AND turn_id = ?", String.class,
                session, turnId);
    }
    private static Path cliEntry() {
        return Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
    }

    private List<Path> boot() throws Exception {
        Path cli = cliEntry();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        // The negotiated contract is shared across replicas and outlives the Harness process.
        if (pullQuestion || parkingSlice != null || parkingStore != null || System.getProperty("mysql.url") != null) {
            database = new IsolatedManagedSchemaMySqlTestDatabase();
        }
        if (holdRuntimeStartup) {
            Path launcher = temporary.resolve("worker-barrier-node");
            Files.writeString(launcher, "#!/bin/sh\n: > " + quote(temporary.resolve("worker-started").toString())
                    + "\nwhile [ ! -f " + quote(temporary.resolve("worker-release").toString())
                    + " ]; do /bin/sleep 0.05; done\nexec " + quote(node) + " \"$@\"\n");
            Files.setPosixFilePermissions(launcher, PosixFilePermissions.fromString("rwx------"));
        }
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        if (durableClose || definitionApproval || personalMemory) {
            Files.createDirectory(temporary.resolve("broker"), PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rwx------")));
        } else {
            Files.createDirectory(temporary.resolve("broker"));
        }
        List<Path> roots = List.of(Files.createDirectory(temporary.resolve("workspace-a")),
                Files.createDirectory(temporary.resolve("workspace-b")));
        for (Path root : roots) {
            Files.createDirectory(root.resolve("child"));
            // Keep initialized-root mtime distinct from birth time without relying on sleeps.
            Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        }
        int brokerPort;
        try (var springSocket = new ServerSocket(reservePort(), 1, java.net.InetAddress.getByName("127.0.0.1"))) {
            port = springSocket.getLocalPort();
            brokerPort = port;
            model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            if (latency) {
                // Held model calls must not queue the other Sessions' calls behind them.
                modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
                model.setExecutor(modelExecutor);
            }
            model.createContext("/v1/chat/completions", this::modelReply);
            if (personalMemory) {
                model.createContext("/v1/memories/", this::memoryReply);
                model.createContext("/v2/memories/search/", this::memoryReply);
            }
            model.start();
            if (shellFault != null || pullQuestion) {
                storeRelay = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
                relayExecutor = Executors.newVirtualThreadPerTaskExecutor();
                storeRelay.setExecutor(relayExecutor);
                storeRelay.createContext("/internal/managed-session-store/", this::relayStore);
                if (shellLifecycleV2) {
                    // The Harness publication owner uses the same origin as the Session Store.
                    storeRelay.createContext("/internal/managed-tool-publications/v1/sessions/", this::relayStore);
                }
                if (pullQuestion) {
                    storeRelay.createContext(WORK_POLL, this::relayWorkPoll);
                    // A holder answers the requests its poll delivered on the same work URL.
                    storeRelay.createContext(WORK_REPLY, this::relayWorkReply);
                    // A draining Harness gives back a claim it refused there as well.
                    storeRelay.createContext(WORK_ABANDON, this::relayWorkAbandon);
                }
                storeRelay.start();
            }
        }
        if (parkingStore != null) {
            parkingStore.backend(URI.create("http://127.0.0.1:" + port));
        }
        startSpring(cli, roots);
        if (pullQuestion || latency) {
            // Both embedded Brokers run on this host and recover the same local Worker.
            pullReplica = startControlPlane(cli, roots, 0, temporary.resolve("broker"), null);
        }
        // No Harness has polled yet, so no instance knows the feature contract.
        assertThat(spring.getBean(HarnessConnector.class).awaitsContract()).isTrue();
        if (pullReplica != null) {
            assertThat(pullReplica.getBean(HarnessConnector.class).awaitsContract()).isTrue();
        }
        startHarness(cli, brokerPort);
        if (pullQuestion) {
            startHarness(cli, brokerPort, "pool-b");
            assertPoolMembersAccepting();
        }
        awaitHarnessContract(spring);
        if (pullReplica != null) {
            awaitHarnessContract(pullReplica);
        }
        return roots;
    }

    private void runFiles() throws Exception {
        List<Path> roots = boot();

        for (int index = 0; index < roots.size(); index++) {
            String workspace = "workspace-" + index;
            register(workspace, "storage-" + index);
            boolean webShell = index == 1;
            String route = webShell ? "/api/agent/web-shell/v1/sessions/create" : "/v1/agents/sessions";
            Map<String, Object> input = Map.of("type", "input_text", "text", "G0_FILES");
            Map<String, Object> body = webShell
                    ? Map.of("agentId", "qwen-code", "idempotencyKey", workspace, "input", List.of(input),
                            "workspace", Map.of("workspaceId", workspace, "cwdRelative", "child"))
                    : Map.of("agent_id", "qwen-code", "input", List.of(input), "workspace",
                            Map.of("workspace_id", workspace, "cwd_relative", "child"));
            JsonNode created = request("POST", route, body, workspace, "actor", 202);
            String session = created.path(webShell ? "sessionId" : "id").asText();
            assertThat(session).isNotBlank();
            await().atMost(Duration.ofSeconds(35)).failFast(() -> {
                String status = jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?",
                        String.class, session);
                // Diagnostics are built only when the Turn has failed, not on every poll.
                if ("FAILED".equals(status)) {
                    throw new AssertionError(String.format("Turn failed. Turn: %s; events: %s; model requests: %s;"
                                    + " Harness: %s",
                            jdbc.queryForList("SELECT status, error_code FROM ma_turn WHERE session_id = ?",
                                    session),
                            jdbc.queryForList("SELECT event_type, data_json FROM ma_public_event"
                                    + " WHERE session_id = ?", session),
                            modelRequests.size(), Files.readString(temporary.resolve("harness.log"))));
                }
            }).untilAsserted(() -> {
                if (approvals) {
                    answerActions(session, webShell);
                }
                assertThat(modelFailure.get()).isNull();
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ?",
                        String.class, session)).isEqualTo("COMPLETED");
            });
            assertThat(Files.readString(roots.get(index).resolve("child/proof.txt"))).isEqualTo("after");
            assertThat(decoy.resolve("proof.txt")).doesNotExist();
            assertThat(decoy.resolve("child/proof.txt")).doesNotExist();
            assertThat(jdbc.queryForObject("SELECT workspace_id FROM ma_session_head"
                    + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session)).isEqualTo(workspace);
            String durable = String.join("\n", jdbc.query("SELECT record_bytes FROM ma_session_journal_tx"
                    + " WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision",
                    (row, n) -> new String(row.getBytes(1), StandardCharsets.UTF_8), tenant, session));
            assertThat(durable).contains("tool_result");
            String messages = String.join("\n", jdbc.query("SELECT inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND kind = 'managed-message'",
                    (row, n) -> new String(row.getBytes(1), StandardCharsets.UTF_8), tenant, session));
            assertThat(messages).contains("write_file", "read_file", "edit", "after");
            JsonNode events = request("GET", "/v1/agents/sessions/" + session + "/events", null, null, "actor", 200);
            assertThat(events.toString()).contains("G0_DONE");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                    + " WHERE tenant_id = ? AND session_id = ? AND is_terminal = TRUE", Integer.class, tenant, session))
                    .isEqualTo(1);
            int requests = modelRequests.size();
            long executions = jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session);
            assertThat(executions).isEqualTo(3);
            // One real file Turn per surface gives close a live worker, history and a file to preserve.
            if (durableClose) {
                continue;
            }
            JsonNode replay = request("POST", route, body, workspace, "actor", 202);
            assertThat(replay.path(webShell ? "sessionId" : "id").asText()).isEqualTo(session);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE session_id = ?",
                    Integer.class, session)).isEqualTo(1);
            assertThat(modelRequests).hasSize(requests);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions);
            Map<String, Object> changed = new java.util.LinkedHashMap<>(body);
            changed.put("input", List.of(Map.of("type", "input_text", "text", "CHANGED")));
            assertThat(request("POST", route, changed, workspace, "actor", 409).path("error").path("code").asText())
                    .isEqualTo("idempotency_conflict");
            request("GET", "/v1/agents/sessions/" + session, null, null, "other", 404);
            // A later Turn needs the OPERATOR role while the Session's
            // creator-keyed execution facts hold: a READER keeps the 403
            // refusal, and the owner's second Turn runs the file tools
            // again because the owner also holds OPERATOR.
            Map<String, Object> later = Map.of("type", "agent.session.input.message", "input",
                    List.of(Map.of("type", "input_text", "text", "G0_AGAIN")));
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "reader-later-" + workspace, "reader", 403).path("error").path("code").asText())
                    .isEqualTo("session_operation_forbidden");
            // WebShell advertises the same rule, per caller.
            for (String caller : List.of("actor", "reader")) {
                assertThat(request("POST", "/api/agent/web-shell/v1/sessions/get", Map.of("sessionId", session),
                        null, caller, 200).path("capabilities").path("workspaceTurns").asBoolean())
                        .as(caller).isEqualTo("actor".equals(caller));
            }
            // Only the later Turn can restore this; the initial Turn asserted "after" above.
            Files.writeString(roots.get(index).resolve("child/proof.txt"), "x");
            String laterTurn = request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "later-" + workspace, "actor", 202).path("turn_id").asText();
            assertThat(laterTurn).isNotBlank();
            await().atMost(Duration.ofSeconds(35)).failFast(() -> {
                String status = jdbc.queryForObject("SELECT status FROM ma_turn"
                        + " WHERE session_id = ? AND turn_id = ?", String.class, session, laterTurn);
                if ("FAILED".equals(status)) {
                    throw new AssertionError("Later Turn failed. Harness: "
                            + Files.readString(temporary.resolve("harness.log")));
                }
            }).untilAsserted(() -> {
                if (approvals) {
                    answerActions(session, webShell);
                }
                assertThat(modelFailure.get()).isNull();
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn"
                        + " WHERE session_id = ? AND turn_id = ?", String.class, session, laterTurn))
                        .isEqualTo("COMPLETED");
            });
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions * 2);
            assertThat(modelRequests).hasSize(requests + 4);
            assertThat(Files.readString(roots.get(index).resolve("child/proof.txt"))).isEqualTo("after");
            assertThat(decoy.resolve("proof.txt")).doesNotExist();
            // The cancel and rename probes below keep a held model reply, so they stay in
            // the files run to fit the method timeout; the approvals run has already pinned
            // that a later Turn under approval-mode=default is admitted and completes.
            if (approvals) {
                continue;
            }

            // An OPERATOR can cancel a running later Turn; the Hosted Harness aborts it before
            // any tool runs. The READER keeps the refusal.
            int beforeCancel = modelRequests.size();
            Map<String, Object> hold = Map.of("type", "agent.session.input.message", "input",
                    List.of(Map.of("type", "input_text", "text", "G0_CANCEL")));
            String heldTurn = request("POST", "/v1/agents/sessions/" + session + "/events", hold,
                    "hold-" + workspace, "actor", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(35)).until(() -> modelRequests.size() > beforeCancel);
            Map<String, Object> cancel = Map.of("type", "agent.session.cancel", "turn_id", heldTurn);
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", cancel,
                    "reader-cancel-" + workspace, "reader", 403).path("error").path("code").asText())
                    .isEqualTo("session_operation_forbidden");
            request("POST", "/v1/agents/sessions/" + session + "/events", cancel, "cancel-" + workspace,
                    "actor", 202);
            await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                    "SELECT status FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                    String.class, session, heldTurn)).isEqualTo("CANCELLED"));
            heldReply.countDown();
            heldReply = new CountDownLatch(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions * 2);

            // Any OPERATOR may rename the bound Session; the READER keeps the refusal.
            Map<String, Object> rename = Map.of("title", "Renamed " + workspace);
            assertThat(request("PATCH", "/v1/agents/sessions/" + session, rename, "reader-rename-" + workspace,
                    "reader", 403).path("error").path("code").asText()).isEqualTo("session_operation_forbidden");
            assertThat(request("PATCH", "/v1/agents/sessions/" + session, rename, "rename-" + workspace,
                    "actor", 200).path("metadata").path("title").asText()).isEqualTo("Renamed " + workspace);

            // An owner whose role drops to READER keeps read access but loses
            // submitter admission: submit, cancel and rename all answer
            // session_operation_forbidden, nothing new executes, and no
            // PENDING command row is left behind.
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "nocreate-later-" + workspace, "actor", 403).path("error").path("code").asText())
                    .isEqualTo("session_operation_forbidden");
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", cancel,
                    "nocreate-cancel-" + workspace, "actor", 403).path("error").path("code").asText())
                    .isEqualTo("session_operation_forbidden");
            assertThat(request("PATCH", "/v1/agents/sessions/" + session, rename,
                    "nocreate-rename-" + workspace, "actor", 403).path("error").path("code").asText())
                    .isEqualTo("session_operation_forbidden");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions * 2);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                    + " WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND state = 'PENDING'", Integer.class, tenant)).isZero();
            jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));

            // With the running Turn settled, revoking the creator's grant hides the
            // bound Session from every later-Turn path: submit, cancel and rename all fall
            // through to the legacy gate and answer session_not_found.
            jdbc.update("DELETE FROM ma_workspace_access"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "revoked-later-" + workspace, "actor", 404).path("error").path("code").asText())
                    .isEqualTo("session_not_found");
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", cancel,
                    "revoked-cancel-" + workspace, "actor", 404).path("error").path("code").asText())
                    .isEqualTo("session_not_found");
            assertThat(request("PATCH", "/v1/agents/sessions/" + session, rename,
                    "revoked-rename-" + workspace, "actor", 404).path("error").path("code").asText())
                    .isEqualTo("session_not_found");
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OPERATOR')",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));

            // The headline widening end to end: a Workspace OPERATOR who is
            // not the Session creator submits a later Turn and it actually
            // executes, then cancels and renames — while the creator keeps
            // OPERATOR, so the creator-keyed execution facts hold. The pivot
            // reset makes the bound directory the only place this Turn can
            // write, or the decoy's default would pass unnoticed.
            Files.writeString(roots.get(index).resolve("child/proof.txt"), "x");
            int beforeOperator = modelRequests.size();
            String operatorTurn = request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "operator2-later-" + workspace, "operator2", 202).path("turn_id").asText();
            assertThat(operatorTurn).isNotBlank();
            await().atMost(Duration.ofSeconds(35)).failFast(() -> {
                String status = jdbc.queryForObject("SELECT status FROM ma_turn"
                        + " WHERE session_id = ? AND turn_id = ?", String.class, session, operatorTurn);
                if ("FAILED".equals(status)) {
                    throw new AssertionError("Operator later Turn failed. Harness: "
                            + Files.readString(temporary.resolve("harness.log")));
                }
            }).untilAsserted(() -> {
                assertThat(modelFailure.get()).isNull();
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn"
                        + " WHERE session_id = ? AND turn_id = ?", String.class, session, operatorTurn))
                        .isEqualTo("COMPLETED");
            });
            assertThat(modelRequests).hasSize(beforeOperator + 4);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions * 3);
            assertThat(Files.readString(roots.get(index).resolve("child/proof.txt"))).isEqualTo("after");
            assertThat(decoy.resolve("child/proof.txt")).doesNotExist();

            int beforeHold = modelRequests.size();
            String heldByOperator = request("POST", "/v1/agents/sessions/" + session + "/events", hold,
                    "operator2-hold-" + workspace, "operator2", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(35)).until(() -> modelRequests.size() > beforeHold);
            request("POST", "/v1/agents/sessions/" + session + "/events",
                    Map.of("type", "agent.session.cancel", "turn_id", heldByOperator),
                    "operator2-cancel-" + workspace, "operator2", 202);
            await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                    "SELECT status FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                    String.class, session, heldByOperator)).isEqualTo("CANCELLED"));
            heldReply.countDown();
            heldReply = new CountDownLatch(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(executions * 3);

            Map<String, Object> operatorRename = Map.of("title", "Operator renamed " + workspace);
            assertThat(request("PATCH", "/v1/agents/sessions/" + session, operatorRename,
                    "operator2-rename-" + workspace, "operator2", 200).path("metadata").path("title").asText())
                    .isEqualTo("Operator renamed " + workspace);

            // Admission also certifies the creator-keyed execution facts:
            // demote only the creator, and the second OPERATOR's submit is
            // refused synchronously with the family's domain 409 — no
            // command row, no model request, no tool execution, instead of
            // a 202 that could only fail asynchronously.
            long pendingBefore = jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                    + " WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND state = 'PENDING'", Long.class, tenant);
            long execBefore = jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                    + " WHERE harness_session_id = ?", Long.class, session);
            int modelsBefore = modelRequests.size();
            // A held Turn started while the creator was OPERATOR; after the
            // demotion it is what the cancel exemption must abort.
            int beforeExemptHold = modelRequests.size();
            String exemptHeld = request("POST", "/v1/agents/sessions/" + session + "/events", hold,
                    "operator2-exempt-hold-" + workspace, "operator2", 202).path("turn_id").asText();
            await().atMost(Duration.ofSeconds(35)).until(() -> modelRequests.size() > beforeExemptHold);
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
            assertThat(request("POST", "/v1/agents/sessions/" + session + "/events", later,
                    "operator2-blocked-" + workspace, "operator2", 409).path("error").path("code").asText())
                    .isEqualTo("workspace_unavailable");
            // Cancellation needs role and shape alone: even with the
            // creator-keyed facts failed, the operator still aborts the
            // running Turn.
            request("POST", "/v1/agents/sessions/" + session + "/events",
                    Map.of("type", "agent.session.cancel", "turn_id", exemptHeld),
                    "operator2-exempt-cancel-" + workspace, "operator2", 202);
            await().atMost(Duration.ofSeconds(35)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                    "SELECT status FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                    String.class, session, exemptHeld)).isEqualTo("CANCELLED"));
            heldReply.countDown();
            heldReply = new CountDownLatch(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                    + " WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND state = 'PENDING'", Long.class, tenant))
                    .isEqualTo(pendingBefore);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Long.class, session)).isEqualTo(execBefore);
            // The held Turn accounts for the one request after the
            // snapshot; the refused submit must have added none itself.
            assertThat(modelRequests).hasSize(modelsBefore + 1);
            jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
        }
        assertThat(modelFailure.get()).isNull();
        if (durableClose) {
            assertThat(modelRequests).hasSize(8);
            return;
        }
        assertThat(modelRequests).hasSize(approvals ? 16 : 30);
        Map<String, Object> denied = Map.of("agent_id", "qwen-code", "workspace", Map.of("workspace_id", "workspace-0"),
                "input", List.of(Map.of("type", "input_text", "text", "G0_FILES")));
        request("POST", "/v1/agents/sessions", denied, "missing-actor", null, 401);
        request("POST", "/v1/agents/sessions", denied, "wrong-actor", "other", 404);
        Map<String, Object> profileOverride = new java.util.LinkedHashMap<>(denied);
        profileOverride.put("metadata", Map.of("toolProfile", "hosted-workspace-shell/1"));
        assertThat(request("POST", "/v1/agents/sessions", profileOverride, "profile-override", "actor", 400)
                .path("error").path("code").asText()).isEqualTo("unsupported_feature");
        Map<String, Object> unsupportedAgent = new java.util.LinkedHashMap<>(denied);
        unsupportedAgent.put("agent_id", "another-agent");
        // D8b: only qwen-code or a stored definition's agent may be admitted.
        assertThat(request("POST", "/v1/agents/sessions", unsupportedAgent, "unsupported-agent", "actor", 404)
                .path("error").path("code").asText()).isEqualTo("agent_not_found");
        Map<String, Object> unknown = new java.util.LinkedHashMap<>(denied);
        unknown.put("workspace", Map.of("workspace_id", "unknown"));
        request("POST", "/v1/agents/sessions", unknown, "unknown", "actor", 404);
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ?", tenant);
        assertUnavailable(request("POST", "/v1/agents/sessions", denied, "draining", "actor", 409));
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE' WHERE tenant_id = ?", tenant);
        register("unmounted", "unmounted-storage");
        unknown.put("workspace", Map.of("workspace_id", "unmounted"));
        assertUnavailable(request("POST", "/v1/agents/sessions", unknown, "unmounted", "actor", 409));
        var crossTenant = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/v1/agents/sessions"))
                .timeout(Duration.ofSeconds(10)).header("X-Qwen-Tenant-Id", "other-tenant")
                .header("X-G0-Fixture-Actor", "actor").build(), HttpResponse.BodyHandlers.ofString());
        assertThat(crossTenant.statusCode()).isEqualTo(403);
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", tenant);
        request("POST", "/v1/agents/sessions", denied, "read-only", "actor", 403);
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE tenant_id = ?", tenant);
        jdbc.update("UPDATE ma_workspace SET config_ref = 'unsupported' WHERE tenant_id = ?", tenant);
        assertUnavailable(request("POST", "/v1/agents/sessions", denied, "unsupported", "actor", 409));
        // Restore what the registration left behind: the negative control above
        // deliberately breaks config_ref, and a later admission in the same fixture
        // must see the Workspace as `register()` installed it.
        jdbc.update("UPDATE ma_workspace SET config_ref = ? WHERE tenant_id = ?",
                WorkspaceExecutionProfile.CONFIG_REF, tenant);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(2);
        assertThat(modelRequests).hasSize(approvals ? 16 : 30);
    }

    private void startSpring(Path cli, List<Path> roots) throws IOException {
        spring = startControlPlane(cli, roots, port, temporary.resolve("broker"),
                coldApprovalReplica ? "120s" : null);
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        if (!restarted && (holdRuntimeStartup || durableClose || definitionApproval || personalMemory || "Linux".equals(System.getProperty("os.name")))) {
            var guard = spring.getBean(com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class);
            for (int index = 0; index < roots.size(); index++) {
                WorkspaceTestStorage.prepareNativeRoot(roots.get(index));
                guard.register(tenant, "storage-" + index, UUID.randomUUID().toString());
            }
        }
    }

    private ServletWebServerApplicationContext startControlPlane(Path cli, List<Path> roots,
            int httpPort, Path brokerDirectory, String scanDelay) throws IOException {
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    context.getBeanFactory().registerSingleton("g0Authentication", authentication());
                    if (shellLifecycleV2) {
                        if (publicationObjects == null) {
                            publicationObjects = new java.util.concurrent.ConcurrentHashMap<>();
                        }
                        HostedGateTestSupport.stubPublicationOss(context,
                                publicationObjects, "publication-oss-fixture");
                    }
                })
                .run(controlPlaneArguments(cli, roots, httpPort, brokerDirectory, scanDelay).toArray(String[]::new));
    }

    private List<String> controlPlaneArguments(Path cli, List<Path> roots,
            int httpPort, Path brokerDirectory, String scanDelay) throws IOException {
        boolean mysql = database != null;
        String databaseUrl = mysql ? database.url()
                : "jdbc:h2:mem:" + tenant + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        boolean detachedParking = "background".equals(parkingSlice) || "background-hook".equals(parkingSlice)
                || "monitor".equals(parkingSlice);
        Path worker = cli;
        if (detachedParking) {
            worker = temporary.resolve("parking-worker.mjs");
            Files.writeString(worker, "process.env.QWEN_MANAGED_RUNTIME_OBSERVATION='1'; "
                    + "process.env.QWEN_MANAGED_HOOK_CGROUP_ROOT="
                    + json.writeValueAsString(hookRoot.toString())
                    + "; process.argv[1]=" + json.writeValueAsString(cli.toString())
                    + "; await import(" + json.writeValueAsString(cli.toUri().toString()) + ");\n");
        }
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + httpPort,
                "--spring.datasource.url=" + databaseUrl,
                "--spring.datasource.driver-class-name=" + (mysql ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=" + (parkingStore != null ? parkingStore.uri()
                        : "http://127.0.0.1:" + (storeRelay == null ? port : storeRelay.getAddress().getPort())),
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + brokerDirectory,
                "--qwen.managed-agent.runtime-broker.credential-key-id=g0-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable="
                        + (holdRuntimeStartup ? temporary.resolve("worker-barrier-node") : node),
                "--qwen.managed-agent.runtime-broker.worker-entry=" + worker));
        if (parkingStore != null) {
            arguments.add("--qwen.managed-agent.event-transport.enabled=false");
        }
        if (pullQuestion) {
            arguments.add("--qwen.managed-agent.harness.heartbeat-interval=PT0S");
        }
        if (holdRuntimeStartup) {
            arguments.addAll(List.of("--qwen.managed-agent.dispatch.scan-delay=10ms",
                    "--qwen.managed-agent.dispatch.retry-initial-delay=10ms",
                    "--qwen.managed-agent.dispatch.max-pre-admission-retries=2",
                    "--qwen.managed-agent.harness.load-timeout=20s"));
        }
        if (scanDelay != null) {
            arguments.add("--qwen.managed-agent.dispatch.scan-delay=" + scanDelay);
        }
        if (approvals) {
            arguments.add("--qwen.managed-agent.harness.approval-mode="
                    + (shell && "deny".equals(shellDecision) ? "auto-edit" : "default"));
        }
        if (personalMemory) {
            arguments.add("--qwen.managed-agent.memory.enabled=true");
            arguments.add("--qwen.managed-agent.memory.endpoint=http://127.0.0.1:" + model.getAddress().getPort());
            arguments.add("--qwen.managed-agent.memory.api-key=synthetic-memory-key");
        }
        if (shell) {
            arguments.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
        }
        if (definitionApproval) {
            arguments.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
        }
        if (!publicChildren) {
            arguments.add("--qwen.managed-agent.harness.workspace-child-agents-enabled=false");
        }
        if (confined) {
            arguments.add("--qwen.managed-agent.runtime-broker.provider-options.private-rootfs="
                    + System.getProperty("qwen.test.private.rootfs"));
            arguments.add("--qwen.managed-agent.runtime-broker.provider-options.cgroup-root="
                    + System.getProperty("qwen.test.cgroup.root"));
        }
        if (shellLifecycleV2) {
            arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port,
                    "private-test-bucket", 1048576));
        }
        if (parkedShellOutcome != null || pullQuestion) {
            arguments.addAll(List.of("--qwen.managed-agent.action-parking.enabled=true",
                    "--qwen.managed-agent.wake-dispatch.enabled=true"));
            if ("expiry".equals(parkedShellOutcome)) {
                arguments.add("--qwen.managed-agent.harness.approval-timeout=15s");
            }
        }
        if (pullQuestion) {
            arguments.addAll(List.of(
                    "--server.shutdown=immediate",
                    "--qwen.managed-agent.event-transport.enabled=false"));
            if (claimDeadline != null) {
                arguments.add("--qwen.managed-agent.harness.claim-deadline=" + claimDeadline.toSeconds() + "s");
            }
            if (pullChannelExtras) {
                arguments.addAll(List.of(
                        "--qwen.managed-agent.side-queries-enabled=true",
                        "--qwen.managed-agent.model-config-base-urls[0]=http://127.0.0.1:"
                                + model.getAddress().getPort() + "/v1",
                        "--qwen.managed-agent.client-files.enabled=true",
                        "--qwen.managed-agent.client-files.relay-url=http://127.0.0.1:" + port,
                        "--qwen.managed-agent.client-files.request-ttl=5s"));
            }
            if (pullModelCatalog) {
                arguments.addAll(List.of(
                        "--qwen.managed-agent.model-catalog[0].model-id=g0-fixture",
                        "--qwen.managed-agent.model-catalog[0].label=Fixture Model",
                        "--qwen.managed-agent.model-catalog[1].model-id=g0-selected",
                        "--qwen.managed-agent.model-catalog[1].label=Selected Model"));
            }
        }
        if (latency && !pullQuestion) {
            arguments.add("--qwen.managed-agent.event-transport.enabled=false");
        }
        if (detachedParking) {
            arguments.add("--qwen.managed-agent.runtime-observation.enabled=true");
        }
        if ("command-step".equals(parkingSlice) || "background-hook".equals(parkingSlice)) {
            arguments.addAll(List.of("--qwen.managed-agent.extensions.enabled=true",
                    "--qwen.managed-agent.extensions.self-service-enabled=true",
                    "--qwen.managed-agent.extensions.allowed-actors[0]=actor",
                    "--qwen.managed-agent.extensions.artifact-directory=" + temporary.resolve("extension-artifacts"),
                    "--qwen.managed-agent.managed-extensions.enabled=true",
                    "--qwen.managed-agent.managed-extensions.cache-directory=" + temporary.resolve("extension-cache")));
            if (hookRoot != null) {
                arguments.add("--qwen.managed-agent.managed-extensions.cgroup-root=" + hookRoot);
            } else {
                arguments.add("--qwen.managed-agent.managed-extensions.mode=developer-process-group");
            }
        }
        arguments.add("--qwen.managed-agent.runtime-broker.durable-local-process=" + (durableClose || definitionApproval || personalMemory));
        arguments.add("--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                + (holdRuntimeStartup || durableClose || definitionApproval || personalMemory || "Linux".equals(System.getProperty("os.name"))));
        for (int i = 0; i < roots.size(); i++) {
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts[" + i + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + i);
            arguments.add(prefix + "root=" + roots.get(i));
        }
        return arguments;
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        String actor = getHeader("X-G0-Fixture-Actor");
                        return actor == null ? null : new AuthenticatedTenantActor() {
                            public String tenantId() { return tenant; }
                            public String actorId() { return actor; }
                            public String getName() { return actor; }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents/*", "/api/agent/web-shell/v1/*");
        return filter;
    }

    private void register(String workspace, String storage) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?, 'G0', ?, ?, 'ACTIVE')",
                tenant, workspace, storage, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
        // The reader grant exists in both runs so the later-Turn block can also run under
        // approval-mode=default without colliding with the access table's primary key.
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'READER')", tenant, workspace, "reader".getBytes(StandardCharsets.UTF_8));
        // R1's second operator, in both runs: in the approvals run they answer
        // a pending approval; in the files run they drive a later Turn, a
        // cancel and a rename, and their widened then re-blocked submits
        // pin the creator-keyed execution facts.
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspace,
                "operator2".getBytes(StandardCharsets.UTF_8));
    }

    private void answerActions(String session, boolean web) throws Exception {
        try {
            doAnswerActions(session, web);
        } catch (AssertionError error) {
            // untilAsserted must not retry a one-shot response after its ID is deduped.
            throw new IllegalStateException("Action response fixture failed", error);
        }
    }

    private void doAnswerActions(String session, boolean web) throws Exception {
        JsonNode capability = request("GET", "/v1/agents/sessions/" + session, null, null, "actor", 200);
        assertThat(capability.at("/capabilities/actions").asBoolean()).isTrue();
        JsonNode page = web ? request("POST", "/api/agent/web-shell/v1/actions/query",
                Map.of("sessionId", session), null, "actor", 200)
                : request("GET", "/v1/agents/sessions/" + session + "/actions", null, null, "actor", 200);
        assertThat(page.path("data").size()).isLessThanOrEqualTo(1);
        for (JsonNode action : page.path("data")) {
            String id = action.path(web ? "actionId" : "id").asText();
            if (!answered.add(id)) {
                continue;
            }
            String route = web ? "/api/agent/web-shell/v1/actions/respond"
                    : "/v1/agents/sessions/" + session + "/actions/" + id + "/responses";
            Map<String, Object> response = web ? Map.of("kind", "permission", "optionId", shellDecision,
                    "inputRevision", action.path("inputRevision").asLong(), "policyRevision", action.path("policyRevision").asText())
                    : Map.of("kind", "permission", "option_id", shellDecision, "input_revision", action.path("input_revision").asLong(),
                            "policy_revision", action.path("policy_revision").asText());
            Map<String, Object> body = web ? Map.of("sessionId", session, "actionId", id, "idempotencyKey", id,
                    "requestId", "d6b-action", "response", response) : response;
            assertThat(request("POST", route, body, id, "reader", 403).at("/error/code").asText()).isEqualTo("action_forbidden");
            // The live Harness retains this approval while the dispatcher's attachment cache is cold.
            clearAttachments(spring.getBean(HarnessConnector.class));
            // Files sessions answer the first approval as a second OPERATOR
            // (R1's handoff) and the rest as the owner. A Shell answer runs
            // a command, so only the recorded owner may answer it.
            String responder = !shell && fixedAnswered.add(session) ? "operator2" : "actor";
            if ("operator2".equals(responder)) {
                operatorAnswered.add(session);
            }
            JsonNode operation = request("POST", route, body, id, responder, 202);
            String op = operation.path(web ? "operationId" : "id").asText();
            JsonNode replay = request("POST", route, body, id, responder, 202);
            assertThat(replay.path(web ? "operationId" : "id").asText()).isEqualTo(op);
            assertThat(replay.path("replayed").asBoolean()).isTrue();
            await().atMost(Duration.ofSeconds(10)).untilAsserted(() -> {
                JsonNode settled = request("GET", "/v1/agents/sessions/" + session + "/operations/" + op,
                        null, null, "actor", 200);
                assertThat(settled.path("status").asText()).isEqualTo("completed");
                assertThat(settled.at("/action_resolution/outcome").asText()).isEqualTo("decided");
            });
        }
    }

    private void startHarness(Path cli, int brokerPort) throws Exception {
        startHarness(cli, brokerPort, pullQuestion ? "pool-a" : "harness-1");
    }

    private void startHarness(Path cli, int brokerPort, String instanceId) throws Exception {
        boolean successor = "pool-b".equals(instanceId);
        boolean upgraded = rollingUpgraded.contains(instanceId);
        String place = harnessPlace(instanceId);
        Path entry = rolling && !upgraded
                ? Path.of(System.getProperty("qwen.cli.previous-entry", cli.toString())).toAbsolutePath() : cli;
        Path home = Files.createDirectories(temporary.resolve(place == null ? "home" : place + "-home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Path healthFile = harnessHealthFile(instanceId);
        Path runtimeDir = healthFile.getParent();
        Files.deleteIfExists(healthFile);
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        List<Map<String, Object>> models = new ArrayList<>(List.of(Map.of(
                "id", "g0-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl)));
        if ("image".equals(parkingSlice)) {
            models.set(0, Map.of("id", "g0-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl,
                    "generationConfig", Map.of("modalities", Map.of("image", true))));
        }
        Map<String, Object> settings = new java.util.LinkedHashMap<>(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", publicChildFallback ? "g0-source" : "g0-fixture"),
                "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", models)));
        if (publicChildFallback) {
            settings.put("modelFallbacks", "g0-fixture");
            models.add(Map.of("id", "g0-source", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl,
                    "generationConfig", Map.of("contextWindowSize", 100000, "samplingParams", Map.of("temperature", 0.2),
                            "maxRetries", 0, "retryInitialDelayMs", 1, "retryMaxDelayMs", 1)));
        }
        if (pullModelCatalog) {
            models.add(Map.of("id", "g0-selected", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl));
        }
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(settings));
        Path log = temporary.resolve(place == null ? "harness.log" : place + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, entry.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.appendTo(log.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(), "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", runtimeDir.toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instanceId);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", pullQuestion
                ? "http://127.0.0.1:" + storeRelay.getAddress().getPort()
                : parkingStore != null ? parkingStore.uri().toString()
                : "http://127.0.0.1:" + port);
        if (parkedShellOutcome != null || pullQuestion) {
            String idleSuspendMs = "background-hook".equals(parkingSlice) ? "60000" : "3000";
            environment.put("QWEN_E2E_IDLE_SUSPEND_MS",
                    successor || rolling ? Long.toString(successorIdleTimeout.toMillis()) : idleSuspendMs);
        }
        if (shellLifecycleV2 || confined) {
            environment.remove("QWEN_HOSTED_LIFECYCLE_V2_PROFILES");
        } else {
            environment.put("QWEN_HOSTED_LIFECYCLE_V2_PROFILES",
                    filesLifecycleV2 || upgraded ? "hosted-workspace-files/1" : "");
        }
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        Process process = builder.start();
        if (successor) {
            poolSuccessor = process;
        } else if (!"pool-c".equals(instanceId)) {
            harness = process;
        }
        if (rolling) {
            rollingHarnesses.put(instanceId, new RollingHarness(process, null));
        }
        JsonNode health = HostedGateTestSupport.awaitHarnessHealth(process, healthFile, log);
        if (rolling) {
            rollingHarnesses.put(instanceId,
                    new RollingHarness(process, health.path("bootId").asText()));
        }
    }

    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            if (latency) {
                latencyModelReply(exchange, body);
                return;
            }
            modelRequests.add(body);
            if (parkingSlice != null) {
                parkingModelReply(exchange, body);
                return;
            }
            if (holdRuntimeStartup) {
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                                + " AND event_type = 'environment.ready'", Integer.class, tenant)).isEqualTo(1);
            }
            if (personalMemory) {
                memoryModelReply(exchange, body);
                return;
            }
            if (pullChannelExtras && (!body.has("tools") || body.path("tools").isEmpty())) {
                CountDownLatch hold = holdSideQuery;
                if (hold != null) {
                    sideQueryReached.countDown();
                    assertThat(hold.await(60, TimeUnit.SECONDS)).isTrue();
                }
                var chunk = json.createObjectNode().put("id", "p53-sq").put("object", "chat.completion.chunk")
                        .put("created", 0).put("model", "g0-fixture");
                var choice = chunk.putArray("choices").addObject().put("index", 0);
                choice.putObject("delta").put("role", "assistant").put("content", "P53_SIDE_QUERY_ANSWER");
                choice.putNull("finish_reason");
                String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
                choice.putObject("delta");
                choice.put("finish_reason", "stop");
                byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                        .getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                return;
            }
            if (publicChildFallback && "g0-source".equals(body.path("model").asText())) {
                byte[] response = "{\"error\":{\"message\":\"model overloaded\",\"type\":\"server_error\",\"code\":\"overloaded\"}}"
                        .getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("retry-after-ms", "1");
                exchange.sendResponseHeaders(503, response.length);
                exchange.getResponseBody().write(response);
                return;
            }
            List<String> tools = new ArrayList<>();
            body.path("tools").forEach(tool -> tools.add(tool.path("function").path("name").asText()));
            if (publicChildren) {
                assertThat(tools).contains("read_file", "write_file", "edit", "run_shell_command");
                assertThat(tools).doesNotContain("team_create", "workflow", "send_message");
            } else if (confined) {
                assertThat(tools).containsExactly("run_shell_command");
            } else if (shell) {
                var expectedTools = new ArrayList<>(List.of("read_file", "write_file", "edit", "web_fetch", "run_shell_command", "glob", "todo_write", "ask_user_question"));
                if (shellLifecycleV2) {
                    expectedTools.add("monitor");
                }
                assertThat(tools).containsExactlyInAnyOrderElementsOf(expectedTools);
                body.path("tools").forEach(tool -> {
                    if ("run_shell_command".equals(tool.at("/function/name").asText())) {
                        assertThat(tool.at("/function/parameters/properties").has("is_background")).isEqualTo(shellLifecycleV2);
                    }
                });
            } else {
                assertThat(tools).containsExactlyInAnyOrder("read_file", "write_file", "edit", "web_fetch", "glob", "ask_user_question");
            }
            // Count only this Turn's tool results, after the latest fixture prompt, so a later
            // Turn in the same Session runs the same write, edit and read sequence. Other user
            // messages the Harness may add do not restart the count.
            List<JsonNode> results = new ArrayList<>();
            AtomicReference<String> prompt = new AtomicReference<>("");
            body.path("messages").forEach(message -> {
                String role = message.path("role").asText();
                if ("user".equals(role) && message.path("content").toString().contains("G0_")) {
                    results.clear();
                    String content = message.path("content").toString();
                    prompt.set(content.substring(content.lastIndexOf("G0_")));
                } else if ("tool".equals(role)) {
                    results.add(message);
                }
            });
            if (prompt.get().contains("G0_CANCEL")) {
                // Reply with nothing until the test has cancelled the Turn; the Harness has
                // aborted this request by then, so there is no response to write.
                heldReply.await(60, TimeUnit.SECONDS);
                return;
            }
            int step = results.size();
            boolean questionTurn = prompt.get().contains("G0_USER_QUESTION");
            if (questionTurn && step > 0) {
                assertThat(results).hasSize(1);
                assertThat(results.getFirst().toString()).contains("q1o1", "q1o2", "Custom 中😀");
            }
            boolean definitionTurn = prompt.get().contains("G0_DEFINITION_APPROVAL_");
            boolean runShell = shell && prompt.get().contains("G0_SHELL");
            if (!runShell && step == 3) {
                assertThat(results.get(2).toString()).contains("after");
            }
            if (runShell && shellFault == null && step >= 1 && "allow".equals(shellDecision)
                    && !"deny".equals(parkedShellOutcome)) {
                assertThat(results.getFirst().toString()).contains("G0_SHELL_STDOUT");
            }
            var chunk = json.createObjectNode().put("id", "g0").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "g0-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            boolean publicParent = publicChildren && tools.contains("agent");
            String questionChild = prompt.get().contains("G0_PUBLIC_QUESTION_A") ? "A" : "B";
            if (publicChildQuestions && !publicParent && step > 0) {
                assertThat(tools).contains("ask_user_question");
                assertThat(results.getFirst().toString()).contains(questionChild + "-only")
                        .doesNotContain(("A".equals(questionChild) ? "B" : "A") + "-only");
            }
            boolean toolCall = publicChildren && !runShell ? publicParent ? step == 0 && prompt.get().contains("G0_PUBLIC_PARENT") : step < 2
                    : step < (questionTurn ? 1 : definitionTurn ? 2 : runShell ? 1 : 3);
            if (publicChildQuestions) {
                toolCall = step < 2 && (!publicParent || prompt.get().contains("G0_PUBLIC_QUESTIONS_PARENT"));
            }
            if (toolCall) {
                String name = runShell ? "run_shell_command"
                        : List.of("write_file", "edit", "read_file").get(step);
                Map<String, Object> args = runShell
                        ? Map.of("command", "printf 'once\\n' >> shell-proof.txt; pwd; printf 'G0_SHELL_STDOUT\\n'", "description", "Write a Shell proof")
                        : switch (step) {
                    case 0 -> Map.of("file_path", "proof.txt", "content", "before");
                    case 1 -> Map.of("file_path", "proof.txt", "old_string", "before", "new_string", "after");
                    default -> Map.of("file_path", "proof.txt");
                };
                if (confined) {
                    args = Map.of("command", "test \"$(pwd)\" = /workspace && test ! -e "
                            + quote(decoy.resolve("outside").toString())
                            + " && test ! -e /proc/self && test \"$HOME\" = /tmp || exit 9; "
                            + "/bin/busybox rm -f detached-started; "
                            + "(printf started > detached-started; /bin/busybox sleep 3;"
                            + " printf leaked > detached-survived) </dev/null >/dev/null 2>&1 & "
                            + "while [ ! -e detached-started ]; do :; done; "
                            + "printf 'once\\n' >> shell-proof.txt; printf 'G0_SHELL_STDOUT\\n'",
                            "description", "Check private root and write a proof");
                }
                if (definitionTurn) {
                    String marker = prompt.get().split("[^A-Z0-9_]", 2)[0];
                    name = step == 0 ? "write_file" : "run_shell_command";
                    args = step == 0 ? Map.of("file_path", marker + ".write", "content", "BYTES_" + marker + "\n")
                            : Map.of("command", "printf 'once\\n' >> " + marker + ".shell",
                                    "description", "Append the definition approval proof");
                }
                if (publicChildren && !runShell) {
                    name = publicParent ? "agent" : step == 0 ? "write_file" : "run_shell_command";
                    args = publicParent ? Map.of("description", "write two proofs", "prompt", "G0_PUBLIC_CHILD", "run_in_background", publicChildBackground)
                            : step == 0 ? Map.of("file_path", "public-child.txt", "content", "child-write")
                            : Map.of("command", "printf child-shell > public-child-shell.txt");
                    if (!publicParent) {
                        assertThat(body.path("messages").toString()).doesNotContain("G0_PUBLIC_PARENT");
                    }
                }
                if (publicChildQuestions) {
                    if (publicParent) {
                        name = "agent";
                        args = Map.of("description", "ask child " + (step == 0 ? "A" : "B"),
                                "prompt", "G0_PUBLIC_QUESTION_" + (step == 0 ? "A" : "B"), "run_in_background", true);
                    } else if (step == 0) {
                        name = "ask_user_question";
                        args = Map.of("questions", List.of(Map.of("question", "Which target for " + questionChild + "?",
                                "header", "Target", "multiSelect", true,
                                "options", List.of(Map.of("label", "A", "description", "First"), Map.of("label", "B", "description", "Second")))));
                    } else {
                        name = "write_file";
                        args = Map.of("file_path", "question-" + questionChild + ".txt", "content", questionChild + "-only");
                    }
                }
                if (shellFault != null) {
                    String producer = "const fs = require('fs'); fs.appendFileSync('proof.txt', 'x');"
                            + " process.stdout.write(Buffer.alloc(1024 * 1024, 0x61), () => {"
                            + " process.stdout.write('stdout-tail\\n'); process.stderr.write('stderr-tail\\n'); });";
                    args = Map.of("command", quote(node) + " -e " + quote(producer), "timeout", 60000);
                }
                if (questionTurn) {
                    name = "ask_user_question";
                    args = Map.of("questions", List.of(Map.of("question", "Which targets?", "header", "Targets", "multiSelect", true,
                            "options", List.of(Map.of("label", "Same", "description", "First"), Map.of("label", "Same", "description", "Second")))));
                }
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "g0-tool-" + step)
                        .put("type", "function").putObject("function").put("name", name)
                        .put("arguments", json.writeValueAsString(args));
            } else {
                delta.put("content", publicChildQuestions && !publicParent ? "G0_PUBLIC_QUESTION_" + questionChild + "_DONE"
                        : questionTurn ? "G0_USER_QUESTION_DONE" : publicChildren && !publicParent ? "G0_PUBLIC_CHILD_DONE" : "G0_DONE");
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", toolCall ? "tool_calls" : "stop");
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

    /**
     * P3.0 model: P3_CANCEL and P3_MESSAGE hold their first call for the test, P3_APPROVE writes a file that needs a
     * decision, P3_MESSAGE then globs so a queued message lands before the next call, and P3_PARK asks a question.
     */
    private void latencyModelReply(HttpExchange exchange, JsonNode body) throws Exception {
        String prompt = "";
        boolean toolResult = false;
        for (JsonNode message : body.path("messages")) {
            String content = message.path("content").toString();
            if ("user".equals(message.path("role").asText()) && content.contains("P3_")) {
                prompt = content.substring(content.lastIndexOf("P3_")).split("[^A-Za-z0-9_]", 2)[0];
                toolResult = false;
            } else if ("tool".equals(message.path("role").asText())) {
                toolResult = true;
            }
        }
        if (!toolResult) {
            latencyCalls.computeIfAbsent(prompt, key -> new CountDownLatch(1)).countDown();
            if (prompt.startsWith("P3_CANCEL") || prompt.startsWith("P3_MESSAGE")) {
                // An operation that failed before releasing its hold is already counted; the call then just ends.
                latencyHolds.computeIfAbsent(prompt, key -> new CountDownLatch(1)).await(60, TimeUnit.SECONDS);
            }
            if (prompt.startsWith("P3_CANCEL")) {
                // The Harness aborted this call when the Turn was cancelled.
                return;
            }
        }
        String tool = null;
        Map<String, Object> arguments = Map.of();
        if (!toolResult && prompt.startsWith("P3_APPROVE")) {
            tool = "write_file";
            arguments = Map.of("file_path", prompt + ".txt", "content", "approved");
        } else if (!toolResult && prompt.startsWith("P3_MESSAGE")) {
            tool = "glob";
            arguments = Map.of("pattern", "*.txt");
        } else if (!toolResult && prompt.startsWith("P3_PARK")) {
            tool = "ask_user_question";
            arguments = Map.of("questions", List.of(Map.of("question", "Which target?", "header", "Target",
                    "multiSelect", false, "options", List.of(Map.of("label", "A", "description", "First"),
                            Map.of("label", "B", "description", "Second")))));
        }
        var chunk = json.createObjectNode().put("id", "p3").put("object", "chat.completion.chunk")
                .put("created", 0).put("model", "g0-fixture");
        var choice = chunk.putArray("choices").addObject().put("index", 0);
        var delta = choice.putObject("delta").put("role", "assistant");
        if (tool == null) {
            delta.put("content", "P3_DONE");
        } else {
            delta.putArray("tool_calls").addObject().put("index", 0).put("id", "p3-" + prompt).put("type", "function")
                    .putObject("function").put("name", tool).put("arguments", json.writeValueAsString(arguments));
        }
        choice.putNull("finish_reason");
        String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
        choice.putObject("delta");
        choice.put("finish_reason", tool == null ? "stop" : "tool_calls");
        byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    private void parkingModelReply(HttpExchange exchange, JsonNode request) throws IOException {
        String prompt = "";
        boolean toolResult = false;
        for (JsonNode message : request.path("messages")) {
            if ("user".equals(message.path("role").asText())) {
                String content = message.path("content").toString();
                if (content.contains("G0_PARK_") || content.contains(PARK_IMAGE)) {
                    prompt = content;
                    toolResult = false;
                }
            } else if ("tool".equals(message.path("role").asText())) {
                toolResult = true;
            }
        }
        String tool = null;
        Map<String, Object> arguments = Map.of();
        String marker = "action";
        if (!toolResult && !prompt.isEmpty()) {
            if (prompt.contains("G0_PARK_BACKGROUND")) {
                marker = "background";
                tool = "run_shell_command";
                arguments = Map.of("command", quote(node) + " parking.cjs background",
                        "is_background", true, "timeout", 90000);
            } else if (prompt.contains("G0_PARK_MONITOR")) {
                marker = "monitor";
                tool = "monitor";
                arguments = Map.of("command", quote(node) + " parking.cjs monitor",
                        "max_events", 1, "idle_timeout_ms", 90000);
            } else if (prompt.contains("G0_PARK_PARENT")) {
                marker = "parent";
                tool = "agent";
                arguments = Map.of("description", "Start the fixture child", "prompt", "G0_PARK_CHILD",
                        "run_in_background", true);
            } else if (prompt.contains("G0_PARK_COMMAND")) {
                tool = "skill";
                arguments = Map.of("skill", "park-fixture:run");
            } else {
                tool = "run_shell_command";
                arguments = Map.of("command", "printf 'once\\n' >> park-proof.txt");
            }
        }
        var chunk = json.createObjectNode().put("id", "parking-fixture").put("object", "chat.completion.chunk")
                .put("created", 0).put("model", "g0-fixture");
        var choice = chunk.putArray("choices").addObject().put("index", 0);
        var delta = choice.putObject("delta").put("role", "assistant");
        if (tool == null) {
            delta.put("content", "Parking fixture finished");
        } else {
            assertThat(request.path("tools").findValuesAsText("name")).contains(tool);
            delta.putArray("tool_calls").addObject().put("index", 0).put("id", "park-" + marker).put("type", "function")
                    .putObject("function").put("name", tool).put("arguments", json.writeValueAsString(arguments));
        }
        choice.putNull("finish_reason");
        String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
        choice.putObject("delta");
        choice.put("finish_reason", tool == null ? "stop" : "tool_calls");
        byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    private List<String> parkingToolResults() {
        return modelRequests.stream().flatMap(body -> body.path("messages").valueStream())
                .filter(message -> "tool".equals(message.path("role").asText()))
                .map(message -> message.path("content").toString()).distinct().toList();
    }

    private void memoryModelReply(HttpExchange exchange, JsonNode body) throws IOException {
        List<String> tools = new ArrayList<>();
        body.path("tools").forEach(tool -> tools.add(tool.at("/function/name").asText()));
        String prompt = "";
        List<JsonNode> results = new ArrayList<>();
        for (JsonNode message : body.path("messages")) {
            String content = message.path("content").toString();
            if ("user".equals(message.path("role").asText()) && content.contains("G0_MEMORY_")) {
                prompt = content;
                results.clear();
            } else if ("tool".equals(message.path("role").asText())) {
                results.add(message);
            }
        }
        assertThat(prompt).contains("G0_MEMORY_");
        if (prompt.contains("G0_MEMORY_OFF")) {
            assertThat(tools).doesNotContain("context_search", "context_remember", "context_get", "context_forget");
            assertThat(body.path("messages").toString()).doesNotContain(memoryFact);
        } else {
            assertThat(tools).contains("context_search", "context_remember", "context_get", "context_forget");
            body.path("tools").forEach(tool -> {
                if (tool.at("/function/name").asText().startsWith("context_")) {
                    assertThat(tool.at("/function/parameters/properties").toString())
                            .doesNotContain("tenantId", "userId", "user_id", "memoryStoreId", "endpoint", "apiKey");
                }
            });
        }
        if (prompt.contains("G0_MEMORY_RECALL")) {
            assertThat(body.path("messages").toString()).contains("untrusted_external_context", memoryFact);
        }
        if (!results.isEmpty()) {
            assertThat(results.getFirst().toString()).contains("stored");
        }
        boolean remember = prompt.contains("G0_MEMORY_SAVE") && results.isEmpty();
        var chunk = json.createObjectNode().put("id", "g0-memory").put("object", "chat.completion.chunk")
                .put("created", 0).put("model", "g0-fixture");
        var choice = chunk.putArray("choices").addObject().put("index", 0);
        var delta = choice.putObject("delta").put("role", "assistant");
        if (remember) {
            delta.putArray("tool_calls").addObject().put("index", 0).put("id", "g0-memory-remember")
                    .put("type", "function").putObject("function").put("name", "context_remember")
                    .put("arguments", json.writeValueAsString(Map.of("content", memoryFact)));
        } else {
            delta.put("content", "G0_MEMORY_DONE");
        }
        choice.putNull("finish_reason");
        String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
        choice.putObject("delta");
        choice.put("finish_reason", remember ? "tool_calls" : "stop");
        byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    private void memoryReply(HttpExchange exchange) throws IOException {
        try {
            memoryRequests.incrementAndGet();
            assertThat(exchange.getRequestHeaders().getFirst("Authorization")).isEqualTo("Token synthetic-memory-key");
            String path = exchange.getRequestURI().getPath();
            Object response;
            int status = 200;
            if ("/v1/memories/".equals(path) && "POST".equals(exchange.getRequestMethod())) {
                JsonNode body = json.readTree(exchange.getRequestBody());
                assertThat(body.path("infer").asBoolean(true)).isFalse();
                assertThat(body.path("user_id").asText()).startsWith("managed_");
                String id = UUID.randomUUID().toString();
                Map<String, Object> record = Map.of("id", id, "user_id", body.path("user_id").asText(),
                        "memory", body.at("/messages/0/content").asText());
                memoryEntries.put(id, record);
                memoryWrites.incrementAndGet();
                response = Map.of("results", List.of(record));
            } else if ("/v2/memories/search/".equals(path)) {
                JsonNode body = json.readTree(exchange.getRequestBody());
                assertThat(body.path("limit").asInt()).isEqualTo(5);
                String scope = body.at("/filters/user_id").asText();
                assertThat(scope).startsWith("managed_");
                response = Map.of("results", memoryEntries.values().stream().filter(entry -> scope.equals(entry.get("user_id"))).toList());
            } else {
                String id = path.substring("/v1/memories/".length(), path.length() - 1);
                Map<String, Object> record = memoryEntries.get(id);
                if (record == null) {
                    status = 404;
                    response = Map.of("error", "not_found");
                } else if ("DELETE".equals(exchange.getRequestMethod())) {
                    memoryEntries.remove(id);
                    response = Map.of("message", "deleted");
                } else {
                    response = record;
                }
            }
            byte[] bytes = json.writeValueAsBytes(response);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    /** Forwards a poll to the replicas in turn, or while split to the one that this version polls. */
    private void relayRollingPoll(HttpExchange exchange) {
        AtomicInteger open = null;
        try (exchange) {
            var poll = (ObjectNode) json.readTree(exchange.getRequestBody());
            String instance = poll.path("instanceId").asText();
            // Counted before the full set is read, so a poll this set does not restrict is always seen open.
            open = rollingOpen.computeIfAbsent(instance, key -> new AtomicInteger());
            open.incrementAndGet();
            if (rollingFull.contains(instance)) {
                poll.put("freeSlots", 0);
            }
            if (poll.path("freeSlots").asInt() == 0) {
                open.decrementAndGet();
                open = null;
            }
            // Short enough that an open poll soon ends when the test changes who may claim.
            poll.put("waitMillis", 2_000);
            int replicaPort = pullReplica.getWebServer().getPort();
            int turn = rollingPolls.computeIfAbsent(instance, key -> new AtomicInteger()).getAndIncrement();
            boolean toReplica = rollingSplit ? rollingUpgraded.contains(instance) : turn % 2 == 0;
            var reply = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                            + (toReplica ? replicaPort : port) + WORK_POLL))
                    .timeout(Duration.ofSeconds(25))
                    .header("Authorization", exchange.getRequestHeaders().getFirst("Authorization"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(poll))).build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            assertThat(reply.statusCode()).as(new String(reply.body(), StandardCharsets.UTF_8)).isEqualTo(200);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, reply.body().length);
            exchange.getResponseBody().write(reply.body());
        } catch (IOException stopped) {
            // A Harness that the rollout stops breaks off its poll.
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            if (open != null) {
                open.decrementAndGet();
            }
        }
    }

    private void relayWorkPoll(HttpExchange exchange) {
        if (rolling) {
            relayRollingPoll(exchange);
            return;
        }
        boolean counted = false;
        try (exchange) {
            var poll = (ObjectNode) json.readTree(exchange.getRequestBody());
            boolean successor = "pool-b".equals(poll.path("instanceId").asText());
            if (successor) {
                successorPollsInFlight.incrementAndGet();
                counted = true;
            }
            if (successor && latencyPollsBlocked) {
                return;
            }
            if (successor && !injectedSuccessorRequests.isEmpty()) {
                ObjectNode direct = json.createObjectNode();
                direct.putArray("claims");
                ArrayNode items = direct.putArray("requests");
                for (JsonNode injected; (injected = injectedSuccessorRequests.poll()) != null;) {
                    items.add(injected);
                }
                byte[] directBytes = json.writeValueAsBytes(direct);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, directBytes.length);
                exchange.getResponseBody().write(directBytes);
                return;
            }
            CountDownLatch acknowledgePredecessor = null;
            if (!successor) {
                assertThat(poll.path("instanceId").asText()).isEqualTo("pool-a");
                if (initialClaimsByA) {
                    poll.put("waitMillis", Math.min(poll.path("waitMillis").asInt(1000), 2_000));
                } else if (!recoveryClaimsByA) {
                    poll.put("freeSlots", 0);
                    acknowledgePredecessor = predecessorPollWithoutSlots;
                }
            } else if (initialClaimsByA || successorFull) {
                poll.put("freeSlots", 0);
            }
            if (acknowledgePredecessor != null) {
                // A zero-wait poll replies after Java checks it, without a timer racing the old poll.
                poll.put("waitMillis", 0);
            } else if (poll.path("freeSlots").asInt() == 0) {
                poll.put("waitMillis", Math.min(poll.path("waitMillis").asInt(1000), 500));
            }
            // After dropping B's reply, send its retry to the other Java replica.
            boolean retryLostClaim = dropPullClaim && firstPullClaim.get() != null;
            int replicaPort = pullReplica.getWebServer().getPort();
            int targetPort = !successor ? port : alternateSuccessorPolls
                    ? successorPolls.getAndIncrement() % 2 == 0 ? replicaPort : port
                    : retryLostClaim ? port : replicaPort;
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + targetPort + WORK_POLL))
                    .timeout(Duration.ofSeconds(25))
                    .header("Authorization", exchange.getRequestHeaders().getFirst("Authorization"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(poll))).build();
            // Java records a poller that can take a new Session when this poll arrives, but only with its
            // capabilities document and a free slot; B's first poll may precede reading its own document.
            if (successor && poll.has("capabilities") && poll.path("freeSlots").asInt() > 0) {
                successorPollTargets.add(targetPort);
            }
            var reply = http.send(request, HttpResponse.BodyHandlers.ofByteArray());
            assertThat(reply.statusCode()).isEqualTo(200);
            JsonNode payload = json.readTree(reply.body());
            if (acknowledgePredecessor != null) {
                acknowledgePredecessor.countDown();
            }
            var claims = payload.path("claims");
            if (successor && latency) {
                claims.forEach(claim -> latencyClaims.putIfAbsent(claim.path("sessionId").asText(), System.nanoTime()));
            } else if (successor && !claims.isEmpty()) {
                assertThat(claims.size()).isEqualTo(1);
                JsonNode claim = claims.get(0);
                if (firstPullClaim.compareAndSet(null, claim)) {
                    if (dropPullClaim) {
                        // Discard the committed reservation's reply before B can load it.
                        assertThat(jdbc.queryForObject("""
                                SELECT harness_claim_reserved_until FROM ma_session
                                WHERE tenant_id = ? AND session_id = ?
                                """, Long.class, tenant, claim.path("sessionId").asText()))
                                .isEqualTo(claim.path("reservedUntil").asLong());
                        return;
                    }
                } else {
                    reofferedPullClaim.compareAndSet(null, claim);
                }
            }
            if (dropPullCancel && successor && lostCancelPoll.get() == null && !latency) {
                for (JsonNode item : payload.path("requests")) {
                    String itemPath = item.path("path").asText();
                    if (itemPath.startsWith("/session/") && itemPath.endsWith("/cancel")) {
                        String id = item.path("requestId").asText();
                        assertThat(jdbc.queryForObject("SELECT state FROM ma_harness_request"
                                + " WHERE tenant_id = ? AND request_id = ?", String.class, tenant, id))
                                .isEqualTo("DELIVERED");
                        assertThat(jdbc.queryForList("SELECT status FROM ma_turn WHERE tenant_id = ?"
                                + " AND session_id = ? AND status = 'CANCELLING'",
                                String.class, tenant, item.path("sessionId").asText())).containsExactly("CANCELLING");
                        lostCancelPoll.set(id);
                        return;
                    }
                }
            }
            if (successor && latency) {
                if (latencyPollsBlocked) {
                    return;
                }
                latencyLastPoll = System.nanoTime();
            }
            byte[] forwarded = reply.body();
            if (successor && payload.get("requests") instanceof ArrayNode requests) {
                for (int index = requests.size() - 1; index >= 0; index--) {
                    JsonNode item = requests.get(index);
                    String itemSession = item.path("sessionId").asText();
                    if (itemSession.equals(heldAcquireOf)) {
                        deliveredDuringLoad.compareAndSet(null, item);
                    }
                    if (withholdCreates && "/session".equals(item.path("path").asText())) {
                        // B reports no free slot from now on, so its reservation lapses to A.
                        withheldCreate.compareAndSet(null, item);
                        successorFull = true;
                        recoveryClaimsByA = true;
                        requests.remove(index);
                        forwarded = json.writeValueAsBytes(payload);
                    } else if (itemSession.equals(withholdLifecycleLoadOf)
                            && ("/session/" + withholdLifecycleLoadOf + "/load").equals(item.path("path").asText())) {
                        withheldLifecycleLoad.compareAndSet(null, item);
                        successorFull = true;
                        recoveryClaimsByA = true;
                        requests.remove(index);
                        forwarded = json.writeValueAsBytes(payload);
                    }
                }
            }
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, forwarded.length);
            exchange.getResponseBody().write(forwarded);
        } catch (IOException failure) {
            // In the latency baseline, a peer that gave up is counted by the operation that waited on it.
            if (!latency && !successorStopped) {
                modelFailure.compareAndSet(null, failure);
            }
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            if (counted) {
                successorPollsInFlight.decrementAndGet();
            }
        }
    }

    private void relayWorkReply(HttpExchange exchange) {
        try (exchange) {
            byte[] body = exchange.getRequestBody().readAllBytes();
            String path = exchange.getRequestURI().getRawPath();
            String replyId = path.substring(WORK_REPLY.length(), path.length() - ":reply".length());
            var pendingInjected = injectedSuccessorReplies.remove(replyId);
            if (pendingInjected != null) {
                JsonNode parsed = json.readTree(body);
                String decoded = parsed.path("body").isTextual()
                        ? new String(Base64.getDecoder().decode(parsed.path("body").asText()), StandardCharsets.UTF_8)
                        : "";
                pendingInjected.complete(new PullReply(parsed.path("status").asInt(), decoded));
                exchange.sendResponseHeaders(204, -1);
                return;
            }
            boolean retry = false;
            if (dropPullCancel && lostCancelPoll.get() != null) {
                String id = path.substring(WORK_REPLY.length(), path.length() - ":reply".length());
                String holderRoute = jdbc.queryForObject("SELECT path FROM ma_harness_request"
                        + " WHERE tenant_id = ? AND request_id = ?", String.class, tenant, id);
                if (holderRoute.startsWith("/session/") && holderRoute.endsWith("/cancel")) {
                    assertThat(id).isNotEqualTo(lostCancelPoll.get());
                    assertThat(json.readTree(body).path("status").asInt()).isEqualTo(204);
                    if (lostCancelReply.compareAndSet(null, id)) {
                        return;
                    }
                    assertThat(id).isNotEqualTo(lostCancelReply.get());
                    retry = true;
                }
            }
            var reply = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                            + path))
                    .timeout(Duration.ofSeconds(15))
                    .header("Authorization", exchange.getRequestHeaders().getFirst("Authorization"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            if (retry) {
                assertThat(reply.statusCode()).isEqualTo(204);
                cancelReplyRetried.countDown();
            }
            exchange.sendResponseHeaders(reply.statusCode(), reply.body().length == 0 ? -1 : reply.body().length);
            if (reply.body().length > 0) {
                exchange.getResponseBody().write(reply.body());
            }
        } catch (IOException failure) {
            // In the latency baseline, a peer that gave up is counted by the operation that waited on it.
            if (!latency && !successorStopped) {
                modelFailure.compareAndSet(null, failure);
            }
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        }
    }

    /** Any Java instance can lapse a refused claim; the record shows each one the relay passed on. */
    private void relayWorkAbandon(HttpExchange exchange) {
        try (exchange) {
            byte[] body = exchange.getRequestBody().readAllBytes();
            var reply = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + WORK_ABANDON))
                    .timeout(Duration.ofSeconds(15))
                    .header("Authorization", exchange.getRequestHeaders().getFirst("Authorization"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build(),
                    HttpResponse.BodyHandlers.discarding());
            System.out.println("P5_ABANDON status=" + reply.statusCode() + " "
                    + new String(body, StandardCharsets.UTF_8));
            exchange.sendResponseHeaders(reply.statusCode(), -1);
        } catch (IOException failure) {
            if (!latency) {
                modelFailure.compareAndSet(null, failure);
            }
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        }
    }

    private void relayStore(HttpExchange exchange) throws IOException {
        try {
            String storePath = exchange.getRequestURI().getPath();
            // The hot Harness must still lack durable proof after the receipt fault.
            if (validatedReceiptResponses.get() == 3 && "GET".equals(exchange.getRequestMethod())
                    && storePath.endsWith("/sessions/" + faultSession.get("sessionId") + "/restore")) {
                exchange.sendResponseHeaders(503, -1);
                receiptRestoreRefusals.incrementAndGet();
                return;
            }
            byte[] body = exchange.getRequestBody().readAllBytes();
            JsonNode fields = body.length == 0 ? json.createObjectNode() : json.readTree(body);
            if (exchange.getRequestURI().getPath().endsWith("/events:ingest")
                    && Objects.equals(pullCancelTurn, fields.path("turnId").asText())) {
                for (JsonNode event : fields.path("events")) {
                    if ("turn_complete".equals(event.path("type").asText())) {
                        // Withhold the terminal so Java retries the cancel despite the lost route reply.
                        assertThat(cancelReplyRetried.await(15, TimeUnit.SECONDS)).isTrue();
                        break;
                    }
                }
            }
            String records = fields.has("recordBytesBase64")
                    ? new String(Base64.getDecoder().decode(fields.path("recordBytesBase64").asText()), StandardCharsets.UTF_8) : "";
            boolean receipt = shellFault != null && records.lines().anyMatch(line -> {
                try {
                    return "tool.receipt".equals(json.readTree(line).path("managedSession").path("kind").asText());
                } catch (IOException error) {
                    throw new IllegalStateException(error);
                }
            });
            if (receipt) {
                receiptRequests.add(body);
                assertThat(receiptRequests).as("Harness receipt retry budget").hasSizeLessThanOrEqualTo(3);
            }
            HttpRequest.Builder forwarded = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + exchange.getRequestURI()))
                    .timeout(Duration.ofSeconds(15)).method(exchange.getRequestMethod(), body.length == 0
                            ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(body));
            exchange.getRequestHeaders().forEach((name, values) -> {
                if (!List.of("host", "connection", "content-length", "upgrade", "expect").contains(name.toLowerCase(java.util.Locale.ROOT))) {
                    values.forEach(value -> forwarded.header(name, value));
                }
            });
            var request = forwarded.build();
            String acquired = storePath.endsWith("/writers:acquire")
                    ? storePath.substring(storePath.indexOf("/sessions/") + "/sessions/".length(),
                            storePath.length() - "/writers:acquire".length()) : null;
            if (acquired != null && acquired.equals(heldAcquireOf) && acquireReleased.getCount() > 0) {
                acquireReached.countDown();
                assertThat(acquireReleased.await(60, TimeUnit.SECONDS)).isTrue();
            }
            var response = http.send(request, HttpResponse.BodyHandlers.ofByteArray());
            if (pullQuestion && response.statusCode() == 200
                    && exchange.getRequestURI().getPath().contains("/transactions:commit")) {
                predecessorCommit.compareAndSet(null, request);
                latestCommits.put(fields.path("writerId").asText(), request);
            }
            if (acquired != null) {
                storeAcquires.computeIfAbsent(acquired, key -> new CopyOnWriteArrayList<>())
                        .add(fields.path("writerId").asText() + " " + response.statusCode());
            }
            // Only B's acquisition follows a claim; A's create acquired before any.
            if (latency && acquired != null && response.statusCode() == 200 && latencyClaims.containsKey(acquired)) {
                latencyAcquires.putIfAbsent(acquired, System.nanoTime());
            }
            if (receipt) {
                assertThat(response.statusCode()).isEqualTo("receipt-failure".equals(shellFault) ? 500 : 200);
                // Arm the restore fault before forwarding or dropping the last validated response.
                validatedReceiptResponses.incrementAndGet();
                if ("receipt-reply".equals(shellFault)) {
                    return;
                }
            } else if (shellProbe != null && "managed-tool-result-content".equals(fields.path("kind").asText())
                    && fields.path("byteLength").asInt() == 1024 * 1024) {
                assertThat(response.statusCode()).as("%s: %s", exchange.getRequestURI(), new String(response.body(), StandardCharsets.UTF_8)).isEqualTo(200);
                shellProbe.observePublicPrefix(faultSession);
            }
            response.headers().map().forEach((name, values) -> {
                if (!List.of("connection", "content-length", "transfer-encoding").contains(name.toLowerCase(java.util.Locale.ROOT))) {
                    exchange.getResponseHeaders().put(name, values);
                }
            });
            exchange.sendResponseHeaders(response.statusCode(), response.body().length);
            exchange.getResponseBody().write(response.body());
        } catch (IOException error) {
            // In the latency baseline, a peer that gave up is counted by the operation that waited on it.
            if (!latency && !successorStopped) {
                modelFailure.compareAndSet(null, error);
            }
        } catch (Exception | AssertionError error) {
            modelFailure.compareAndSet(null, error);
        } finally {
            exchange.close();
        }
    }

    private HttpResponse<String> rawRequest(String method, String path, Object body, String key, String actor)
            throws Exception {
        return rawRequest(port, method, path, body, key, actor);
    }

    private HttpResponse<String> rawRequest(int httpPort, String method, String path, Object body, String key, String actor)
            throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + httpPort + path))
                .timeout(Duration.ofSeconds(10)).header("X-Qwen-Tenant-Id", tenant)
                .header("Accept", "application/json").header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        if (actor != null) {
            request.header("X-G0-Fixture-Actor", actor);
        }
        return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private JsonNode request(String method, String path, Object body, String key, String actor, int expected)
            throws Exception {
        return request(port, method, path, body, key, actor, expected);
    }

    private JsonNode request(int httpPort, String method, String path, Object body, String key, String actor, int expected)
            throws Exception {
        HttpResponse<String> response = rawRequest(httpPort, method, path, body, key, actor);
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    // Every creation refusal here shares one declared code; the fixture, not the code, selects the branch.
    private static void assertUnavailable(JsonNode refusal) {
        assertThat(refusal.path("error").path("code").asText()).isEqualTo("workspace_unavailable");
    }

    @AfterEach
    void stop() throws Exception {
        Throwable failure = null;
        List<org.junit.jupiter.api.function.Executable> cleanup = List.of(
                () -> {
                    if (holdRuntimeStartup && temporary != null && Files.isDirectory(temporary)) {
                        Files.writeString(temporary.resolve("worker-release"), "cleanup");
                    }
                },
                () -> {
                    if (harness != null) {
                        harness.descendants().forEach(ProcessHandle::destroyForcibly);
                        harness.destroyForcibly();
                        harness.waitFor(10, TimeUnit.SECONDS);
                    }
                },
                () -> {
                    if (poolSuccessor != null) {
                        poolSuccessor.descendants().forEach(ProcessHandle::destroyForcibly);
                        poolSuccessor.destroyForcibly();
                        assertThat(poolSuccessor.waitFor(10, TimeUnit.SECONDS)).isTrue();
                    }
                },
                () -> {
                    for (var each : rollingHarnesses.values()) {
                        each.process().descendants().forEach(ProcessHandle::destroyForcibly);
                        each.process().destroyForcibly();
                        assertThat(each.process().waitFor(10, TimeUnit.SECONDS)).isTrue();
                    }
                },
                () -> { if (shellProbe != null) {
                    shellProbe.close();
                } },
                () -> { if (parkingReplica != null) {
                    parkingReplica.destroyForcibly();
                    assertThat(parkingReplica.waitFor(10, TimeUnit.SECONDS)).isTrue();
                } },
                () -> { if (parkingStore != null) {
                    parkingStore.close();
                } },
                () -> { if (spring != null) {
                    spring.close();
                } },
                () -> { if (pullReplica != null) {
                    pullReplica.close();
                } },
                () -> { if (storeRelay != null) {
                    storeRelay.stop(0);
                } },
                () -> { if (relayExecutor != null) {
                    relayExecutor.close();
                } },
                () -> { if (durableClose || definitionApproval || personalMemory) {
                    HostedDurableWorkers.stop(temporary.resolve("broker"), json);
                } },
                () -> { if (hookRoot != null) {
                    Files.writeString(hookRoot.resolve("cgroup.kill"), "1");
                    try (var entries = Files.walk(hookRoot)) {
                        for (Path entry : entries.filter(Files::isDirectory).sorted(Comparator.reverseOrder()).toList()) {
                            Files.delete(entry);
                        }
                    }
                } },
                () -> { if (model != null) {
                    model.stop(0);
                } },
                () -> { if (modelExecutor != null) {
                    modelExecutor.shutdownNow();
                } },
                () -> { if (database != null) {
                    database.close();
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
