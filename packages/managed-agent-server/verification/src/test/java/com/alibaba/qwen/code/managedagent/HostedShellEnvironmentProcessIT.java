package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileAttribute;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.MatchResult;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * The Session and Turn settings of a host across the real Managed Agent
 * Server, the packaged Hosted Harness and its Runtime Worker: each command
 * prints the environment its own process received, and the model requests show
 * the additional instructions, the Skills and the Workspace rules.
 */
class HostedShellEnvironmentProcessIT {
    private static final String TOKEN = "hosted-shell-environment";
    private static final String DIGEST = "sha256:" + "e".repeat(64);
    private static final String WORKSPACE = "environment-workspace";
    private static final String PRINT =
            "printf '%s/%s' \"${PROJECT_ID-unset}\" \"${RESOURCE_GROUP_ID-unset}\"";
    private static final String BACKGROUND = "BACKGROUND";
    private static final String HELD = "HELD";
    private static final String MOVED = "MOVED";
    private static final String REFUSED = "is disabled for this Turn";
    private static final FileAttribute<Set<PosixFilePermission>> OWNER_ONLY =
            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"));

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final Set<String> answered = ConcurrentHashMap.newKeySet();
    @TempDir private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process harness;
    private final List<Path> harnessLogs = new ArrayList<>();
    private IsolatedManagedSchemaMySqlTestDatabase mysqlDatabase;
    private Path hookRoot;
    private Path child;
    private Path cli;
    private String node;
    private String modelUrl;
    private int port;

    @AfterEach
    void tearDown() throws Exception {
        List<Executable> cleanup = List.of(
                this::stopHarness,
                () -> {
                    if (spring != null) {
                        spring.close();
                    }
                },
                () -> HostedDurableWorkers.stop(temporary.resolve("broker"), json),
                () -> {
                    if (hookRoot != null) {
                        HostedGateTestSupport.removeCgroup(hookRoot);
                    }
                },
                () -> {
                    if (model != null) {
                        model.stop(0);
                    }
                },
                () -> {
                    if (mysqlDatabase != null) {
                        mysqlDatabase.close();
                    }
                });
        Throwable failure = null;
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
        if (failure instanceof Exception exception) {
            throw exception;
        }
        if (failure instanceof Error error) {
            throw error;
        }
    }

    @Test
    @Timeout(180)
    void eachTurnRunsWithTheValuesItStartedWith() throws Exception {
        boot(false);

        String first = create("first", Map.of("PROJECT_ID", "alpha", "RESOURCE_GROUP_ID", "rg1"), "RULES_ALPHA");
        assertThat(run(first, "a1", "A1", null, null)).isEqualTo("alpha/rg1");
        assertThat(run(first, "a2", "A2", Map.of("RESOURCE_GROUP_ID", "rg2"), "RULES_TURN")).isEqualTo("alpha/rg2");
        assertThat(run(first, "a3", "A3", null, "")).isEqualTo("alpha/rg1");

        // Two Sessions on one Workspace keep their own values while they run together.
        String second = create("second", Map.of("PROJECT_ID", "gamma", "RESOURCE_GROUP_ID", "rg3"), "RULES_GAMMA");
        String firstTurn = submit(first, "a4", "A4", null, null);
        String secondTurn = submit(second, "b1", "B1", null, null);
        awaitCompleted(first, firstTurn);
        awaitCompleted(second, secondTurn);
        assertThat(output("A4")).isEqualTo("alpha/rg1");
        assertThat(output("B1")).isEqualTo("gamma/rg3");

        // A change made while a command waits for approval applies from the next Turn on.
        String held = submit(first, "a5", HELD, null, null);
        JsonNode action = await().atMost(Duration.ofSeconds(60)).until(() -> pendingAction(first), found -> found != null);
        assertThat(action.toString()).contains("PROJECT_ID-unset").doesNotContain("alpha", "managedEnvironment");
        replace(first, "switch", 1, "environment", Map.of("PROJECT_ID", "beta"));
        replace(first, "switch-rules", 1, "additional_instructions", "RULES_BETA");
        answer(first, action);
        awaitCompleted(first, held);
        assertThat(output(HELD)).isEqualTo("alpha/rg1");
        assertThat(run(first, "a6", "A6", null, null)).isEqualTo("beta/unset");

        // A Turn that another Harness takes over after a crash keeps the values it started with.
        String moved = submit(first, "a9", MOVED, Map.of("RESOURCE_GROUP_ID", "rg5"), "RULES_MOVED");
        JsonNode waiting = await().atMost(Duration.ofSeconds(60)).until(() -> pendingAction(first), found -> found != null);
        replace(first, "moved", 2, "environment", Map.of("PROJECT_ID", "gamma"));
        replace(first, "moved-rules", 2, "additional_instructions", "RULES_DELTA");
        stopHarness();
        startHarness("environment-harness-2");
        answer(first, waiting);
        awaitCompleted(first, moved);
        assertThat(output(MOVED)).isEqualTo("beta/rg5");

        // A detached command gets the same values as a foreground one.
        awaitCompleted(first, submit(first, "a7", BACKGROUND, Map.of("RESOURCE_GROUP_ID", "rg4"), null));
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                assertThat(child.resolve("background.txt")).as("%s", modelRequests.getLast().path("messages"))
                        .hasContent("gamma/rg4"));

        replace(first, "clear", 3, "environment", Map.of());
        replace(first, "clear-rules", 3, "additional_instructions", "");
        assertThat(run(first, "a8", "A8", null, null)).isEqualTo("unset/unset");
        assertThat(run(second, "b2", "B2", null, null)).isEqualTo("gamma/rg3");

        assertThat(modelRequests.toString()).doesNotContain("managedEnvironment", "shellEnvironment");
        for (Path log : harnessLogs) {
            assertThat(Files.readString(log)).doesNotContain("gamma", "RULES_");
        }
        assertInstructions(Map.ofEntries(Map.entry("A1", "RULES_ALPHA"), Map.entry("A2", "RULES_TURN"),
                Map.entry("A3", ""), Map.entry("A4", "RULES_ALPHA"), Map.entry("B1", "RULES_GAMMA"),
                Map.entry(HELD, "RULES_ALPHA"), Map.entry("A6", "RULES_BETA"), Map.entry(MOVED, "RULES_MOVED"),
                Map.entry(BACKGROUND, "RULES_DELTA"), Map.entry("A8", ""), Map.entry("B2", "RULES_GAMMA")));
    }

    @Test
    @Timeout(180)
    void eachTurnUsesTheSkillsItStartedWith() throws Exception {
        boot(true);
        Path source = Files.createDirectory(temporary.resolve("data-tools"));
        json.writeValue(source.resolve("qwen-extension.json").toFile(),
                Map.of("name", "data-tools", "version", "1.0.0"));
        Files.writeString(Files.createDirectories(source.resolve("skills/export")).resolve("SKILL.md"),
                "---\nname: export\ndescription: LISTED_EXPORT\n---\nLOADED_EXPORT\n");
        Pin extension = HostedGateTestSupport.publishExtension(spring, tenant, WORKSPACE, source);
        String agent = request("POST", "/v1/agents", Map.of("model", Map.of(), "instructions", "Use the Skills.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default"),
                "skills", List.of(Map.of("name", "review", "description", "LISTED_REVIEW", "body", "LOADED_REVIEW",
                        "base_directory", "."))), "agent", 202).path("id").asText();
        Map<String, Object> creation = new HashMap<>(Map.of("agent_id", agent, "input", List.of(),
                "extensionPins", List.of(extension),
                "workspace", Map.of("workspace_id", WORKSPACE, "cwd_relative", "child")));
        String second = request("POST", "/v1/agents/sessions", creation, "second", 202).path("id").asText();
        creation.put("disabled_skills", List.of("review", "EXPORT"));
        String first = request("POST", "/v1/agents/sessions", creation, "first", 202).path("id").asText();
        assertThat(menu(first)).isEmpty();
        // The Skills of an Extension join the menu once the first Turn installed it.
        assertThat(menu(second)).containsExactly("review");

        assertSkills(first, "SKILLS_OFF", null, List.of());
        assertSkills(second, "SKILLS_ON", null, List.of("REVIEW", "EXPORT"));
        assertSkills(first, "SKILLS_ONE", List.of("review"), List.of("EXPORT"));
        assertSkills(first, "SKILLS_BACK", null, List.of());

        // A Turn waits for approval while the list is cleared and another Harness takes over.
        String waiting = submitSkills(first, "SKILLS_WAIT", null);
        JsonNode action = await().atMost(Duration.ofSeconds(60)).until(() -> pendingAction(first), found -> found != null);
        replace(first, "clear", 1, "disabled_skills", List.of());
        stopHarness();
        startHarness("environment-harness-2");
        answer(first, action);
        awaitCompleted(first, waiting);
        assertSkills("SKILLS_WAIT", List.of());
        assertThat(menu(first)).containsExactlyInAnyOrder("review", "data-tools:export");

        assertSkills(first, "SKILLS_NEXT", null, List.of("REVIEW", "EXPORT"));

        // A child agent has the Skills of its Agent, without those that the launching Turn could not use.
        awaitCompleted(first, submitSkills(first, "SKILLS_PARENT", List.of("review")));
        List<JsonNode> childRequests = modelRequests.stream()
                .filter(request -> "SKILLS_CHILD".equals(prompt(request.path("messages")))).toList();
        assertThat(childRequests).hasSize(2);
        assertThat(childRequests.toString()).contains(REFUSED).doesNotContain("LISTED_", "LOADED_");
    }

    @Test
    @Timeout(180)
    void eachSessionFollowsTheWorkspaceRulesItStartedWith() throws Exception {
        boot(false);
        Files.writeString(child.resolve("README.md"), "readme\n".repeat(2000));
        Path queries = Files.createDirectory(child.resolve("queries"));
        Files.writeString(queries.resolve("report.sql"), "select 1");
        Files.writeString(queries.resolve("other.sql"), "select 2");

        // The first Session imports the files of the Workspace.
        Path rules = child.resolveSibling(".qwen/rules");
        Files.createDirectories(rules.resolve("data"));
        for (var file : ruleFiles("ONE")) {
            Files.writeString(child.resolveSibling(file.get("name")), file.get("text"));
        }
        Files.writeString(rules.resolve("huge.md"), "MARK_HUGE_ONE".repeat(6000));
        String first = create("first", Map.of(), "HOST_TEXT");
        assertRules(first, "FILES_FIRST", null, List.of("BASE_ONE", "BASE_ONE", "BASE_ONE SQL_ONE", "BASE_ONE SQL_ONE"));
        String second = create("second", Map.of(), "");
        assertRules(second, "FILES_README", null, List.of("BASE_ONE", "BASE_ONE"));

        // A sync reaches only the Sessions that start after it.
        String route = "/v1/agents/workspaces/" + WORKSPACE + "/rules";
        JsonNode imported = request("GET", route, null, null, 200);
        assertThat(imported.path("files").findValuesAsText("name"))
                .containsExactly(".qwen/rules/base.md", ".qwen/rules/data/sql.md");
        assertThat(imported.path("skipped").toString())
                .isEqualTo("[{\"name\":\".qwen/rules/huge.md\",\"reason\":\"file_too_large\"}]");
        assertThat(imported.path("truncated").asBoolean(true)).isFalse();
        syncRules(1L, "TWO");
        compact(first);
        assertRules(first, "FILES_LATER", "TURN_TEXT", List.of("BASE_ONE SQL_ONE", "BASE_ONE SQL_ONE"));
        assertThat(modelRequests.getLast().toString()).contains("SUMMARY").doesNotContain("report.sql");
        String third = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", WORKSPACE, "cwd_relative", "child/queries")), "third", 202)
                .path("id").asText();
        assertRules(third, "FILES_NESTED", null, List.of("BASE_TWO", "BASE_TWO SQL_TWO"));

        // Another Harness has the rules that were active, and activates more for the Session that had none.
        stopHarness();
        startHarness("environment-harness-2");
        assertRules(first, "FILES_MOVED", "", List.of("BASE_ONE SQL_ONE", "BASE_ONE SQL_ONE"));
        assertRules(second, "FILES_FIRST", null, List.of("BASE_ONE", "BASE_ONE", "BASE_ONE SQL_ONE", "BASE_ONE SQL_ONE"));

        // An import replaces them by the files that the Workspace has now. Without rules there is no text about them.
        Files.move(rules, rules.resolveSibling("moved"));
        assertThat(request("POST", route, Map.of("expectedRevision", 2, "importFromWorkspace", true), null, 200)
                .toString()).isEqualTo("{\"revision\":3,\"files\":[],\"skipped\":[],\"truncated\":false}");
        assertRules(create("fourth", Map.of(), ""), "FILES_NONE", null, List.of("", "", "", ""));
        assertThat(modelRequests.getLast().toString()).doesNotContain("Rule from", "Rules not");
    }

    private static List<Map<String, String>> ruleFiles(String version) {
        return List.of(Map.of("name", ".qwen/rules/data/sql.md",
                        "text", "---\npaths: ['child/queries/**/*.sql']\n---\nMARK_SQL_" + version),
                Map.of("name", ".qwen/rules/base.md", "text", "MARK_BASE_" + version));
    }

    private void syncRules(long expectedRevision, String version) throws Exception {
        Map<String, Object> body = Map.of("expectedRevision", expectedRevision, "ruleFiles", ruleFiles(version));
        HttpResponse<String> response = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                        + "/internal/managed-workspaces/v1/workspaces/" + WORKSPACE + "/rules"))
                .header("X-Qwen-Tenant-Id", tenant).header("Authorization", "Bearer " + TOKEN)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(200);
    }

    /** Runs one Turn; each of its model requests has exactly these rules, in this order and before the host's text. */
    private void assertRules(String session, String marker, String instructions, List<String> expected)
            throws Exception {
        int before = modelRequests.size();
        awaitCompleted(session, submit(session, marker + session, marker, null, instructions));
        assertThat(rules(before)).as(marker).isEqualTo(expected);
        assertThat(modelRequests.subList(before, modelRequests.size()).toString())
                .doesNotContainPattern("(HOST|TURN)_TEXT[^\"]*MARK_");
    }

    /** The rules in each model request from this one on. */
    private List<String> rules(int from) {
        return modelRequests.subList(from, modelRequests.size()).stream()
                .map(request -> Pattern.compile("(?<=MARK_)[A-Z]+_[A-Z]+").matcher(request.toString()).results()
                        .map(MatchResult::group).collect(Collectors.joining(" "))).toList();
    }

    /** Replaces the whole conversation, with its tool calls, by a summary. */
    private void compact(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        String operation = request("POST", route + "/compress", Map.of("expected_compaction_revision", 0), "compact", 202)
                .path("id").asText();
        JsonNode done = await().atMost(Duration.ofSeconds(60)).until(
                () -> request("GET", route + "/operations/" + operation, null, null, 200),
                state -> "completed".equals(state.path("status").asText()));
        assertThat(done.path("outcome").asText()).isEqualTo("compressed");
    }

    private void assertSkills(String session, String marker, List<String> disabled, List<String> expected)
            throws Exception {
        awaitCompleted(session, submitSkills(session, marker, disabled));
        assertSkills(marker, expected);
    }

    /** The model sees exactly these Skills in the whole Turn; it calls both and only these load. */
    private void assertSkills(String marker, List<String> expected) {
        List<JsonNode> requests = modelRequests.stream()
                .filter(request -> marker.equals(prompt(request.path("messages")))).toList();
        assertThat(requests).hasSizeGreaterThanOrEqualTo(2);
        for (JsonNode request : requests) {
            assertThat(Pattern.compile("(?<=LISTED_)[A-Z]+").matcher(request.toString()).results()
                    .map(MatchResult::group).distinct()).as("Skills of %s", marker)
                    .containsExactlyInAnyOrderElementsOf(expected);
        }
        List<String> results = new ArrayList<>();
        requests.getLast().path("messages").forEach(message -> {
            if ("user".equals(message.path("role").asText())) {
                results.clear();
            } else if ("tool".equals(message.path("role").asText())) {
                results.add(message.path("content").toString());
            }
        });
        for (String skill : List.of("REVIEW", "EXPORT")) {
            assertThat(results.stream().filter(result -> result.contains("LOADED_" + skill)).count())
                    .as("%s in %s: %s", skill, marker, results).isEqualTo(expected.contains(skill) ? 1 : 0);
        }
        assertThat(results.stream().filter(result -> result.contains(REFUSED)).count()).as("%s", results)
                .isEqualTo(2 - expected.size());
    }

    private List<String> menu(String session) throws Exception {
        List<String> names = new ArrayList<>();
        request("GET", "/v1/agents/sessions/" + session + "/skills", null, null, 200).path("skills")
                .forEach(skill -> names.add(skill.path("name").asText()));
        return names;
    }

    private String submitSkills(String session, String marker, List<String> disabled) throws Exception {
        Map<String, Object> event = new HashMap<>(Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", marker))));
        if (disabled != null) {
            event.put("disabled_skills", disabled);
        }
        return request("POST", "/v1/agents/sessions/" + session + "/events", event, marker, 202)
                .path("turn_id").asText();
    }

    /** Every request of a Turn, before and after its tool call, carries its text once and no other text. */
    private void assertInstructions(Map<String, String> expected) {
        Map<String, Integer> seen = new HashMap<>();
        for (JsonNode request : modelRequests) {
            String marker = prompt(request.path("messages"));
            String text = expected.get(marker);
            seen.merge(marker, 1, Integer::sum);
            assertThat(Pattern.compile("RULES_[A-Z]+").matcher(request.toString()).results().map(MatchResult::group))
                    .as("instructions of %s", marker)
                    .containsExactlyElementsOf(text.isEmpty() ? List.of() : List.of(text));
        }
        assertThat(seen.keySet()).isEqualTo(expected.keySet());
        assertThat(seen.values()).allMatch(requests -> requests >= 2);
    }

    private String create(String key, Map<String, String> environment, String instructions) throws Exception {
        return request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspace_id", WORKSPACE, "cwd_relative", "child"),
                "environment", environment, "additional_instructions", instructions), key, 202).path("id").asText();
    }

    private void replace(String session, String key, long revision, String field, Object value) throws Exception {
        String route = "/v1/agents/sessions/" + session + "/" + Map.of("environment", "environment",
                "additional_instructions", "instructions", "disabled_skills", "disabled-skills").get(field);
        request("PUT", route, Map.of("expected_revision", revision, field, value), key, 200);
        JsonNode read = request("GET", route, null, null, 200);
        assertThat(read.path("revision").asLong()).isEqualTo(revision + 1);
        assertThat(read.path(field)).isEqualTo(json.valueToTree(value));
    }

    private String run(String session, String key, String marker, Map<String, String> environment, String instructions)
            throws Exception {
        awaitCompleted(session, submit(session, key, marker, environment, instructions));
        return output(marker);
    }

    private String submit(String session, String key, String marker, Map<String, String> environment,
            String instructions) throws Exception {
        Map<String, Object> event = new HashMap<>(Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", marker))));
        if (environment != null) {
            event.put("environment", environment);
        }
        if (instructions != null) {
            event.put("additional_instructions", instructions);
        }
        return request("POST", "/v1/agents/sessions/" + session + "/events", event, key, 202)
                .path("turn_id").asText();
    }

    private void awaitCompleted(String session, String turn) {
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        await().atMost(Duration.ofSeconds(60))
                .failFast(() -> "FAILED".equals(HostedGateTestSupport.turnStatus(jdbc, tenant, session, turn)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    JsonNode action = pendingAction(session);
                    if (action != null) {
                        answer(session, action);
                    }
                    assertThat(HostedGateTestSupport.turnStatus(jdbc, tenant, session, turn)).isEqualTo("COMPLETED");
                });
    }

    private JsonNode pendingAction(String session) throws Exception {
        for (JsonNode action : request("GET", "/v1/agents/sessions/" + session + "/actions", null, null, 200)
                .path("data")) {
            if (!answered.contains(action.path("id").asText())) {
                return action;
            }
        }
        return null;
    }

    private void answer(String session, JsonNode action) throws Exception {
        String id = action.path("id").asText();
        request("POST", "/v1/agents/sessions/" + session + "/actions/" + id + "/responses",
                Map.of("kind", "permission", "option_id", "allow",
                        "input_revision", action.path("input_revision").asLong(),
                        "policy_revision", action.path("policy_revision").asText()), id, 202);
        answered.add(id);
    }

    /** What the command of the Turn with this prompt printed, as the model saw it. */
    private String output(String marker) {
        for (int index = modelRequests.size() - 1; index >= 0; index--) {
            JsonNode messages = modelRequests.get(index).path("messages");
            JsonNode last = messages.path(messages.size() - 1);
            if ("tool".equals(last.path("role").asText()) && marker.equals(prompt(messages))) {
                var printed = Pattern.compile("(?:alpha|beta|gamma|unset)/(?:rg\\d|unset)")
                        .matcher(last.path("content").toString());
                assertThat(printed.find()).as("output of %s: %s", marker, last).isTrue();
                return printed.group();
            }
        }
        throw new AssertionError("No tool result reached the model for " + marker);
    }

    private static String prompt(JsonNode messages) {
        String found = "";
        for (JsonNode message : messages) {
            if ("user".equals(message.path("role").asText())) {
                String text = message.path("content").toString();
                for (String marker : List.of("A1", "A2", "A3", "A4", "A6", "A8", "B1", "B2", BACKGROUND, HELD, MOVED,
                        "SKILLS_OFF", "SKILLS_ON", "SKILLS_WAIT", "SKILLS_BACK", "SKILLS_ONE", "SKILLS_NEXT",
                        "SKILLS_PARENT", "SKILLS_CHILD", "FILES_FIRST", "FILES_README", "FILES_LATER", "FILES_NESTED",
                        "FILES_MOVED", "FILES_NONE")) {
                    if (text.contains(marker)) {
                        found = marker;
                    }
                }
            }
        }
        return found;
    }

    /** The tool call of the model in this round of the Turn; null ends the Turn. */
    private static Map.Entry<String, Map<String, Object>> call(JsonNode messages) {
        int round = 0;
        for (JsonNode message : messages) {
            String role = message.path("role").asText();
            round = "user".equals(role) ? 0 : "assistant".equals(role) ? round + 1 : round;
        }
        String marker = prompt(messages);
        boolean background = BACKGROUND.equals(marker);
        Map.Entry<String, Map<String, Object>> shell = Map.entry("run_shell_command", Map.of(
                "command", background ? PRINT + " > background.txt" : PRINT,
                "is_background", background, "description", "print the environment"));
        Map.Entry<String, Map<String, Object>> review = Map.entry("skill", Map.of("skill", "review"));
        Map.Entry<String, Map<String, Object>> export = Map.entry("skill", Map.of("skill", "data-tools:export"));
        var rounds = switch (marker) {
            case "SKILLS_WAIT" -> List.of(shell, review, export);
            case "SKILLS_PARENT" -> List.of(Map.entry("agent",
                    Map.<String, Object>of("description", "use the Skills", "prompt", "SKILLS_CHILD",
                            "run_in_background", false)));
            case "SKILLS_CHILD" -> List.of(review);
            case "FILES_README" -> List.of(read("README.md"));
            case "FILES_LATER", "FILES_MOVED" -> List.of(read("queries/other.sql"));
            case "FILES_NESTED" -> List.of(read("report.sql"));
            case "FILES_FIRST", "FILES_NONE" ->
                    List.of(read("README.md"), read("queries/report.sql"), read("queries/other.sql"));
            default -> marker.startsWith("SKILLS_") ? List.of(review, export) : List.of(shell);
        };
        return round < rounds.size() ? rounds.get(round) : null;
    }

    private static Map.Entry<String, Map<String, Object>> read(String path) {
        return Map.entry("read_file", Map.of("file_path", path));
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            modelRequests.add(body);
            JsonNode messages = body.path("messages");
            boolean compaction = messages.path(messages.size() - 1).path("content").toString().contains("state_snapshot");
            var call = compaction ? null : call(messages);
            var chunk = json.createObjectNode().put("id", "environment").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "environment-model");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call != null) {
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "call-" + modelRequests.size())
                        .put("type", "function").putObject("function").put("name", call.getKey())
                        .put("arguments", json.writeValueAsString(call.getValue()));
            } else {
                delta.put("content", compaction ? "<state_snapshot>SUMMARY</state_snapshot>" : "done");
            }
            choice.putNull("finish_reason");
            String start = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call != null ? "tool_calls" : "stop");
            byte[] response = (start + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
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

    private void boot(boolean skills) throws Exception {
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        node = System.getProperty("node.executable", System.getProperty("qwen.node", "node"));
        temporary = temporary.toRealPath();
        Files.createDirectory(temporary.resolve("decoy"));
        Path root = Files.createDirectory(temporary.resolve("workspace"));
        child = Files.createDirectory(root.resolve("child"));
        Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        model.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
        modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        port = HostedGateTestSupport.reservePort();
        boolean mysql = System.getProperty("mysql.url") != null;
        if (mysql) {
            mysqlDatabase = new IsolatedManagedSchemaMySqlTestDatabase();
        }

        List<String> arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + (mysql ? mysqlDatabase.url() : "jdbc:h2:mem:" + tenant
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"),
                "--spring.datasource.driver-class-name=" + (mysql ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.shell-environment-keys=PROJECT_ID,RESOURCE_GROUP_ID",
                "--qwen.managed-agent.host-instructions-enabled=true",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.session-store.writer-lease-duration=8s",
                "--qwen.managed-agent.dispatch.lease-duration=9s",
                "--qwen.managed-agent.dispatch.lease-renew-interval=3s",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.workspace-shell-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.events.poll-interval=25ms",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                // Child agents need a durable local process.
                "--qwen.managed-agent.runtime-broker.durable-local-process=" + skills,
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary.resolve("decoy"),
                "--qwen.managed-agent.runtime-broker.state-directory="
                        + Files.createDirectory(temporary.resolve("broker"), OWNER_ONLY),
                "--qwen.managed-agent.runtime-broker.credential-key-id=environment-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + root));
        arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port, "shell-environment", 1 << 20));
        if (skills) {
            arguments.addAll(List.of("--qwen.managed-agent.skill-disabling-enabled=true",
                    "--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1",
                    "--qwen.managed-agent.extensions.enabled=true",
                    "--qwen.managed-agent.extensions.self-service-enabled=true",
                    "--qwen.managed-agent.extensions.allowed-actors[0]=actor",
                    "--qwen.managed-agent.extensions.artifact-directory=" + temporary.resolve("artifacts"),
                    "--qwen.managed-agent.managed-extensions.enabled=true",
                    "--qwen.managed-agent.managed-extensions.cache-directory="
                            + Files.createDirectory(temporary.resolve("cache"), OWNER_ONLY)));
            if ("Linux".equals(System.getProperty("os.name"))) {
                hookRoot = HostedGateTestSupport.createCgroup("shell-environment");
                arguments.add("--qwen.managed-agent.managed-extensions.cgroup-root=" + hookRoot);
            } else {
                arguments.add("--qwen.managed-agent.managed-extensions.mode=developer-process-group");
            }
        }
        Map<String, byte[]> objects = new ConcurrentHashMap<>();
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    context.getBeanFactory().registerSingleton("environmentAuth",
                            HostedGateTestSupport.authentication(tenant, "shell environment fixture"));
                    HostedGateTestSupport.stubPublicationOss(context, objects, "shell environment OSS");
                })
                .run(arguments.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage-0", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-0',"
                        + " 'Environment Workspace', ?, ?, 'ACTIVE')",
                tenant, WORKSPACE, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", tenant, WORKSPACE, "actor".getBytes(StandardCharsets.UTF_8));
        startHarness("environment-harness-1");
    }

    private void startHarness(String instance) throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home-" + instance));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        // The rules on the disk of a Harness belong to no tenant.
        Files.writeString(Files.createDirectories(config.resolve("rules")).resolve("own.md"), "MARK_HARNESS_OWN");
        Path runtime = temporary.resolve("runtime-" + instance);
        Path healthFile = runtime.resolve("hosted-harness-health.json");
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "environment-model"),
                "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(Map.of("id", "environment-model",
                        "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path harnessLog = temporary.resolve(instance + ".log");
        harnessLogs.add(harnessLog);
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge", "--require-auth", "--no-web",
                "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port,
                "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile()).redirectErrorStream(true)
                .redirectOutput(harnessLog.toFile());
        Map<String, String> environment = builder.environment();
        environment.clear();
        environment.putAll(Map.of(
                "PATH", System.getenv("PATH"),
                "HOME", home.toString(),
                "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", runtime.toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instance);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
        environment.put("TMPDIR", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    private void stopHarness() throws Exception {
        if (harness != null) {
            harness.descendants().forEach(ProcessHandle::destroyForcibly);
            harness.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            harness = null;
        }
    }

    private JsonNode request(String method, String path, Object body, String key, int expected) throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(30)).header("X-Qwen-Tenant-Id", tenant)
                .header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            builder.header("Idempotency-Key", key);
        }
        HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s -> %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }
}
