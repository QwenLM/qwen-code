package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.SessionShellEnvironmentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** See docs/design/2026-12-27-managed-shell-environment.md. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:shell-environment;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedShellEnvironmentAdmissionTest {
    private static final List<InputBlock> INPUT = List.of(new InputBlock("input_text", "go"));
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    private String tenant;
    private HarnessConnector harness;
    private Fixture host;

    private record Fixture(ManagedAgentStore store, JdbcShellEnvironmentStore environments, ManagedAgentService service,
            SessionShellEnvironmentService api) { }

    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant("actor", "OWNER");
        grant("reader", "READER");
        harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsShellEnvironment()).thenReturn(true);
        host = host("PROJECT_ID", "RESOURCE_GROUP_ID");
    }

    @Test
    void everyTurnKeepsTheValuesOfItsAdmission() {
        var created = create("create", values("alpha", "rg1"));
        String session = created.sessionId();
        assertThat(frozen(created)).isEqualTo("alpha/rg1");
        settle(created);
        var override = submit(session, "override", "{\"RESOURCE_GROUP_ID\":\"rg2\"}");
        assertThat(frozen(override)).isEqualTo("alpha/rg2");
        // A change during a Turn reaches only later Turns.
        assertThat(replace(session, "switch", 1, "{\"PROJECT_ID\":\"beta\"}").revision()).isEqualTo(2);
        assertThat(frozen(override)).isEqualTo("alpha/rg2");
        settle(override);
        var next = submit(session, "next", null);
        assertThat(frozen(next)).isEqualTo("beta/unset");
        settle(next);
        var removed = submit(session, "removed", "{\"PROJECT_ID\":null}");
        assertThat(frozen(removed)).isEqualTo("unset/unset");
        settle(removed);
        assertThat(frozen(create("other", values("gamma", "rg3")))).isEqualTo("gamma/rg3");
        assertThat(replace(session, "clear", 2, "{}").values()).isEmpty();
        assertThat(frozen(submit(session, "cleared", null))).isEqualTo("unset/unset");
        assertThat(host.store().requireSession(tenant, session).shellEnvironment()).isTrue();
    }

    @Test
    void aNameTheOperatorRemovedStopsWithTheNextTurn() {
        var created = create("create", values("alpha", "rg1"));
        settle(created);
        host = host("PROJECT_ID");
        assertThat(environment(submit(created.sessionId(), "narrow", null))).isEqualTo("{\"PROJECT_ID\":\"alpha\"}");
        settle(submit(created.sessionId(), "narrow", null));
        host = host();
        assertThat(environment(submit(created.sessionId(), "off", null))).isNull();
        assertThat(environment(created)).isEqualTo("{\"PROJECT_ID\":\"alpha\",\"RESOURCE_GROUP_ID\":\"rg1\"}");
    }

    @Test
    void callersWithoutValuesStoreNothingAndKeepTheirIdempotencyKeys() {
        host = host();
        var plain = create("plain", null);
        assertThat(environment(plain)).isNull();
        assertThat(host.store().requireSession(tenant, plain.sessionId()).shellEnvironment()).isFalse();
        host = host("PROJECT_ID");
        // The same request before and after the operator turned the feature on; an empty object is the same request.
        assertThat(create("plain", null).turnId()).isEqualTo(plain.turnId());
        assertThat(create("plain", "{}").turnId()).isEqualTo(plain.turnId());
        settle(plain);
        var turn = submit(plain.sessionId(), "turn", null);
        assertThat(environment(turn)).isNull();
        assertThat(submit(plain.sessionId(), "turn", "{}").turnId()).isEqualTo(turn.turnId());
        assertCode(() -> submit(plain.sessionId(), "turn", "{\"PROJECT_ID\":\"alpha\"}"), "idempotency_conflict");
        assertCode(() -> create("plain", "{\"PROJECT_ID\":\"alpha\"}"), "idempotency_conflict");
        assertThat(host.api().get(tenant, "actor", plain.sessionId()).values()).isEmpty();
        assertThat(host.api().get(tenant, "actor", plain.sessionId()).revision()).isZero();
    }

    @Test
    void replacingNeedsAnOperatorTheCurrentRevisionAndAnActiveShellSession() {
        String session = create("create", values("alpha", "rg1")).sessionId();
        assertCode(() -> host.api().replace(tenant, "reader", session, "reader", 1, json("{}")), "session_operation_forbidden");
        assertThat(host.api().get(tenant, "reader", session).values()).containsEntry("PROJECT_ID", "alpha");
        assertCode(() -> host.api().get(tenant, "stranger", session), "session_not_found");
        assertCode(() -> host.api().replace(tenant, "stranger", session, "stranger", 1, json("{}")), "session_not_found");
        var changed = replace(session, "change", 1, "{\"PROJECT_ID\":\"beta\"}");
        assertCode(() -> replace(session, "stale", 1, "{}"), "shell_environment_revision_conflict");
        when(harness.supportsShellEnvironment()).thenReturn(false);
        assertThat(replace(session, "change", 1, "{\"PROJECT_ID\":\"beta\"}")).isEqualTo(changed);
        assertCode(() -> replace(session, "change", 1, "{}"), "idempotency_conflict");
        assertCode(() -> replace(session, "old-harness", 2, "{}"), "unsupported_feature");
        assertCode(() -> submit(session, "old-harness-turn", "{\"PROJECT_ID\":\"x\"}"), "unsupported_feature");
        assertCode(() -> create("old-harness-create", values("alpha", "rg1")), "unsupported_feature");
        when(harness.supportsShellEnvironment()).thenReturn(true);
        host = host();
        assertCode(() -> replace(session, "off", 2, "{}"), "unsupported_feature");
        host = host("PROJECT_ID");
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/1' WHERE tenant_id=?", tenant);
        assertCode(() -> replace(session, "no-shell", 2, "{}"), "unsupported_feature");
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-shell/1', status='CLOSED' WHERE tenant_id=?",
                tenant);
        assertCode(() -> replace(session, "closed", 2, "{}"), "session_not_active");
    }

    @Test
    void refusedValuesAreNamedButNeverRepeated() {
        var created = create("create", values("alpha", "rg1"));
        settle(created);
        String session = created.sessionId();
        for (String[] refused : new String[][] {
                {"{\"TENANT_REGION\":\"private\"}", "shell_environment_key_not_allowed"},
                {"{\"PATH\":\"private\"}", "shell_environment_key_not_allowed"},
                {"{\"PROJECT_ID\":\"private\\u0000\"}", "invalid_shell_environment"},
                {"{\"PROJECT_ID\":7}", "invalid_shell_environment"},
                {"{\"PROJECT_ID\":null}", "invalid_shell_environment"},
                {"[\"private\"]", "invalid_shell_environment"}}) {
            assertThatThrownBy(() -> replace(session, "refused", 1, refused[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).as(refused[0]).isEqualTo(refused[1]))
                    .hasMessageNotContaining("private");
        }
        assertThat(host.api().get(tenant, "actor", session).revision()).isEqualTo(1);
        Integer turns = turns();
        assertCode(() -> submit(session, "turn-name", "{\"TENANT_REGION\":\"private\"}"),
                "shell_environment_key_not_allowed");
        assertThat(turns()).isEqualTo(turns);
    }

    @Test
    void theLimitCountsTheSessionAndTheTurnTogether() {
        String[] names = java.util.stream.IntStream.range(0, 9).mapToObj(index -> "K" + index).toArray(String[]::new);
        host = host(names);
        String large = "\":\"" + "a".repeat(1000) + "\"";
        var created = create("large", "{\"" + String.join(large + ",\"", List.of(names).subList(0, 8)) + large + "}");
        settle(created);
        Integer turns = turns();
        assertCode(() -> submit(created.sessionId(), "too-large", "{\"K8" + large + "}"), "invalid_shell_environment");
        assertThat(turns()).isEqualTo(turns);
    }

    @Test
    void storesWorstCaseUtf8EscapedAndNullRemovalSnapshotsInTextColumns() throws Exception {
        // 8 single-char keys with max-size values containing quotes, backslashes, and multi-byte UTF-8,
        // plus 24 max-length (128-char) allowlisted keys frozen as null removals on the Turn.
        var keys = new java.util.ArrayList<String>(32);
        for (int i = 0; i < 8; i++) {
            keys.add(String.valueOf((char) ('A' + i)));
        }
        for (int i = 0; i < 24; i++) {
            String prefix = "K" + i + "_";
            keys.add(prefix + "X".repeat(128 - prefix.length()));
        }
        host = host(keys.toArray(String[]::new));

        var initial = new java.util.LinkedHashMap<String, String>();
        // 7 values of 1024 UTF-8 bytes (mix of ", \, CJK 3-byte, and emoji 4-byte) + 1 value of 1016 bytes.
        // Total non-null key + value bytes = 8 * 1 + 7 * 1024 + 1016 = 8192 (exact ManagedShellEnvironment cap).
        String utf8Unit = "\"\\中😀"; // 1 + 1 + 3 + 4 = 9 UTF-8 bytes; escapes to \"\\中😀 (11 UTF-8 bytes)
        String val1024 = utf8Unit.repeat(113) + "\"\\a\\b\"x"; // 113*9 + 7 = 1024 UTF-8 bytes
        String val1016 = utf8Unit.repeat(112) + "\"\\ab\"xyz"; // 112*9 + 8 = 1016 UTF-8 bytes
        for (int i = 0; i < 7; i++) {
            initial.put(keys.get(i), val1024);
        }
        initial.put(keys.get(7), val1016);
        String initialJson = json.writeValueAsString(initial);

        var created = create("max-utf8", initialJson);
        String sessionId = created.sessionId();
        String turn1Raw = environment(created);
        assertThat(turn1Raw.getBytes(java.nio.charset.StandardCharsets.UTF_8).length)
                .isGreaterThan(10_000)
                .isLessThanOrEqualTo(65_535);
        var turn1 = host.store().findTurn(tenant, sessionId, created.turnId()).orElseThrow();
        var frozen1 = host.store().findTurnSelection(tenant, sessionId, turn1.promptId()).shellEnvironment();
        assertThat(frozen1).hasSize(32);
        assertThat(frozen1.get("A")).isEqualTo(val1024);
        assertThat(frozen1.get("H")).isEqualTo(val1016);
        assertThat(frozen1.get(keys.get(8))).isNull();
        assertThat(frozen1.get(keys.get(31))).isNull();

        // Update Session environment with another escaped UTF-8 value and verify frozen Turn 1 is unchanged,
        // and idempotent retry replays identically.
        String updatedValue = "路径\\\"日本語\"😀";
        String replacePayload = json.writeValueAsString(java.util.Map.of("A", updatedValue));
        var replaced = replace(sessionId, "replace-utf8", 1, replacePayload);
        assertThat(replaced.revision()).isEqualTo(2);
        assertThat(replaced.values()).containsEntry("A", updatedValue);
        assertThat(replace(sessionId, "replace-utf8", 1, replacePayload)).isEqualTo(replaced);
        assertThat(host.store().findTurnSelection(tenant, sessionId, turn1.promptId()).shellEnvironment().get("A"))
                .isEqualTo(val1024);

        settle(created);
        var turn2Admission = submit(sessionId, "override-null", "{\"A\":null}");
        var turn2 = host.store().findTurn(tenant, sessionId, turn2Admission.turnId()).orElseThrow();
        var frozen2 = host.store().findTurnSelection(tenant, sessionId, turn2.promptId()).shellEnvironment();
        assertThat(frozen2).hasSize(32);
        assertThat(frozen2.values()).containsOnlyNulls();
    }

    @Test
    void aWakeTurnKeepsItsFirstAnswer() {
        String session = create("create", values("alpha", "rg1")).sessionId();
        var authorized = new AtomicInteger();
        assertThat(wake(session, "wake-1", authorized::incrementAndGet)).containsEntry("PROJECT_ID", "alpha");
        replace(session, "switch", 1, "{\"PROJECT_ID\":\"beta\"}");
        assertThat(wake(session, "wake-1", authorized::incrementAndGet))
                .containsEntry("PROJECT_ID", "alpha").containsEntry("RESOURCE_GROUP_ID", "rg1");
        // The longest input id that the route accepts.
        String longest = "w".repeat(256);
        assertThat(wake(session, longest, authorized::incrementAndGet))
                .containsEntry("PROJECT_ID", "beta").containsEntry("RESOURCE_GROUP_ID", null);
        assertThat(authorized).hasValue(3);
        assertThatThrownBy(() -> wake(session, "wake-1", () -> {
            throw new ManagedAgentException(409, "managed_session_writer_conflict", "stale");
        })).isInstanceOf(ManagedAgentException.class);

        String plain = create("plain", null).sessionId();
        assertThat(wake(plain, "wake", authorized::incrementAndGet)).isNull();
        host = host();
        assertThat(wake(session, "off", authorized::incrementAndGet)).isNull();
        host = host("PROJECT_ID", "RESOURCE_GROUP_ID");
        replace(plain, "late", 0, "{\"PROJECT_ID\":\"beta\"}");
        assertThat(wake(plain, "wake", authorized::incrementAndGet)).isNull();
        assertThat(wake(session, "off", authorized::incrementAndGet)).isNull();
    }

    private java.util.Map<String, String> wake(String session, String inputId, Runnable authorize) {
        return in(() -> host.environments().bindWake(tenant, session, inputId, authorize));
    }

    private Integer turns() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=?", Integer.class, tenant);
    }

    @Test
    void aChildStartsFromTheTurnThatLaunchedIt() {
        String parent = create("create", values("alpha", "rg1")).sessionId();
        JsonNode launched = json("{\"PROJECT_ID\":\"alpha\",\"RESOURCE_GROUP_ID\":null}");
        CommandAdmission child = in(() -> host.service().createChildSession(tenant, parent, "run-1", "audit", "review",
                false, null, launched, null, null));
        assertThat(frozen(child)).isEqualTo("alpha/unset");
        replace(parent, "switch", 1, "{\"PROJECT_ID\":\"beta\"}");
        assertThat(frozen(child)).isEqualTo("alpha/unset");
        assertThat(in(() -> host.service().createChildSession(tenant, parent, "run-1", "audit", "review", false, null,
                launched, null, null)).sessionId()).isEqualTo(child.sessionId());
        assertCode(() -> replace(child.sessionId(), "child", 1, "{}"), "unsupported_feature");
        assertThat(environment(in(() -> host.service().createChildSession(tenant, parent, "run-2", "audit", "review",
                false)))).isNull();
        assertThat(frozen(in(() -> host.service().createWorkflowChildSession(tenant, parent, "run-3", "workflow/audit",
                1, "a".repeat(64), "return 1;", null, launched, null, null)))).isEqualTo("alpha/unset");
        // What the operator no longer allows is not handed on.
        JsonNode wider = json("{\"PROJECT_ID\":\"alpha\",\"TENANT_REGION\":\"eu\"}");
        CommandAdmission narrowed = in(() -> host.service().createChildSession(tenant, parent, "run-4", "audit",
                "review", false, null, wider, null, null));
        assertThat(host.api().get(tenant, "actor", narrowed.sessionId()).values()).containsOnlyKeys("PROJECT_ID");
        host = host();
        CommandAdmission disabled = in(() -> host.service().createChildSession(tenant, parent, "run-5", "audit",
                "review", false, null, launched, null, null));
        assertThat(environment(disabled)).isNull();
        assertThat(host.store().requireSession(tenant, disabled.sessionId()).shellEnvironment()).isFalse();
    }

    private CommandAdmission create(String key, String environment) {
        return in(() -> host.service().createWorkspaceSession(tenant, "actor", key, "qwen-code", null, null, null, INPUT,
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, null, null, null, null, null,
                null, environment == null ? null : json(environment), null, null));
    }

    private CommandAdmission submit(String session, String key, String environment) {
        return in(() -> host.service().submitTurn(tenant, "actor", key, session, INPUT,
                environment == null ? null : json(environment), null, null));
    }

    private com.alibaba.qwen.code.managedagent.contracts.session.ShellEnvironmentStore.SessionEnvironment replace(
            String session, String key, long revision, String environment) {
        return in(() -> host.api().replace(tenant, "actor", session, key, revision, json(environment)));
    }

    private String environment(CommandAdmission admission) {
        return jdbc.queryForObject("SELECT shell_environment_json FROM ma_turn WHERE tenant_id=? AND turn_id=?",
                String.class, tenant, admission.turnId());
    }

    private String frozen(CommandAdmission admission) {
        var turn = host.store().findTurn(tenant, admission.sessionId(), admission.turnId()).orElseThrow();
        var values = host.store().findTurnSelection(tenant, admission.sessionId(), turn.promptId()).shellEnvironment();
        assertThat(values).containsOnlyKeys("PROJECT_ID", "RESOURCE_GROUP_ID");
        return (values.get("PROJECT_ID") == null ? "unset" : values.get("PROJECT_ID")) + "/"
                + (values.get("RESOURCE_GROUP_ID") == null ? "unset" : values.get("RESOURCE_GROUP_ID"));
    }

    private void settle(CommandAdmission admission) {
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, admission.turnId());
    }

    private Fixture host(String... keys) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/shell-environment")));
        properties.setShellEnvironmentKeys(List.of(keys));
        var store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry,
                properties, new SdkHarnessRules());
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        var environments = new JdbcShellEnvironmentStore(jdbc, json, Clock.systemUTC(), registry, properties);
        return new Fixture(store, environments, service,
                new SessionShellEnvironmentService(service, environments, harness, new RequestDigests()));
    }

    private void grant(String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,?)",
                tenant, actor.getBytes(java.nio.charset.StandardCharsets.UTF_8), role);
    }

    private <T> T in(java.util.function.Supplier<T> action) {
        return new TransactionTemplate(manager).execute(status -> action.get());
    }

    private static String values(String project, String group) {
        return "{\"PROJECT_ID\":\"" + project + "\",\"RESOURCE_GROUP_ID\":\"" + group + "\"}";
    }

    private JsonNode json(String value) {
        try {
            return json.readTree(value);
        } catch (java.io.IOException error) {
            throw new IllegalArgumentException(error);
        }
    }

    private static void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
