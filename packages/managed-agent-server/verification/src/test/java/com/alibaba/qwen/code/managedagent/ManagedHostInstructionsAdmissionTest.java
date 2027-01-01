package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.session.HostInstructionsStore.SessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnSettings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcDisabledSkillsStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHostInstructionsStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTurnSettingsStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.SessionHostInstructionsService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.TextNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** See docs/design/2026-12-30-managed-host-instructions.md. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:host-instructions;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedHostInstructionsAdmissionTest {
    private static final List<InputBlock> INPUT = List.of(new InputBlock("input_text", "go"));
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    private String tenant;
    private HarnessConnector harness;
    private Fixture host;

    private record Fixture(ManagedAgentStore store, JdbcShellEnvironmentStore environments, JdbcTurnSettingsStore settings,
            ManagedAgentService service, SessionHostInstructionsService api) { }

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
        when(harness.supportsHostInstructions()).thenReturn(true);
        host = host(true);
    }

    @Test
    void everyTurnKeepsTheTextOfItsAdmission() {
        var created = create("create", "Alpha");
        String session = created.sessionId();
        assertThat(frozen(created)).isEqualTo("Alpha");
        settle(created);
        var override = submit(session, "override", "Gamma");
        assertThat(frozen(override)).isEqualTo("Gamma");
        // A change during a Turn reaches only later Turns.
        assertThat(replace(session, "switch", 1, "Beta")).isEqualTo(new SessionInstructions(2, "Beta"));
        assertThat(frozen(override)).isEqualTo("Gamma");
        settle(override);
        var next = submit(session, "next", null);
        assertThat(frozen(next)).isEqualTo("Beta");
        settle(next);
        var none = submit(session, "none", "");
        assertThat(frozen(none)).isNull();
        settle(none);
        assertThat(frozen(create("other", "Delta"))).isEqualTo("Delta");
        // The same text again needs no second copy.
        assertThat(replace(session, "back", 2, "Alpha").revision()).isEqualTo(3);
        assertThat(copies(session)).isEqualTo(3);
        assertThat(replace(session, "clear", 3, "")).isEqualTo(new SessionInstructions(4, ""));
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(new SessionInstructions(4, ""));
        assertThat(frozen(submit(session, "cleared", null))).isNull();
        assertThat(host.store().requireSession(tenant, session).hostInstructions()).isTrue();
    }

    @Test
    void aSessionWithoutAWorkspaceTakesATextToo() {
        var created = in(() -> host.service().createSession(tenant, "actor", "create", "qwen-code", null, null, null,
                INPUT, null, null, null, text("Alpha"), null));
        assertThat(frozen(created)).isEqualTo("Alpha");
        assertThat(in(() -> host.service().createSession(tenant, "actor", "create", "qwen-code", null, null, null,
                INPUT, null, null, null, text("Alpha"), null)).turnId()).isEqualTo(created.turnId());
        assertCode(() -> host.api().get(tenant, "stranger", created.sessionId()), "session_not_found");
        assertThat(replace(created.sessionId(), "switch", 1, "Beta").revision()).isEqualTo(2);
        settle(created);
        assertThat(frozen(submit(created.sessionId(), "next", null))).isEqualTo("Beta");
    }

    @Test
    void theOperatorTurnsTheFeatureOffForLaterTurns() {
        var created = create("create", "Alpha");
        settle(created);
        String session = created.sessionId();
        host = host(false);
        var off = submit(session, "off", null);
        assertThat(frozen(off)).isNull();
        settle(off);
        assertThat(frozen(created)).isEqualTo("Alpha");
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(new SessionInstructions(1, "Alpha"));
        assertCode(() -> replace(session, "off", 1, "Beta"), "unsupported_feature");
        assertCode(() -> submit(session, "off-override", "Beta"), "unsupported_feature");
        assertCode(() -> submit(session, "off-none", ""), "unsupported_feature");
        assertCode(() -> create("off", "Alpha"), "unsupported_feature");
        host = host(true);
        assertThat(frozen(submit(session, "on", null))).isEqualTo("Alpha");
    }

    @Test
    void callersWithoutATextStoreNothingAndKeepTheirIdempotencyKeys() {
        host = host(false);
        var plain = create("plain", null);
        assertThat(frozen(plain)).isNull();
        assertThat(host.store().requireSession(tenant, plain.sessionId()).hostInstructions()).isFalse();
        host = host(true);
        // The same request before and after the operator turned the feature on; an empty text is the same creation.
        assertThat(create("plain", null).turnId()).isEqualTo(plain.turnId());
        assertThat(create("plain", "").turnId()).isEqualTo(plain.turnId());
        assertCode(() -> create("plain", "Alpha"), "idempotency_conflict");
        settle(plain);
        var turn = submit(plain.sessionId(), "turn", null);
        assertThat(submit(plain.sessionId(), "turn", null).turnId()).isEqualTo(turn.turnId());
        // For a Turn an empty text means none, which omission does not.
        assertCode(() -> submit(plain.sessionId(), "turn", ""), "idempotency_conflict");
        assertCode(() -> submit(plain.sessionId(), "turn", "Alpha"), "idempotency_conflict");
        assertThat(host.api().get(tenant, "actor", plain.sessionId())).isEqualTo(new SessionInstructions(0, ""));
        assertThat(copies(plain.sessionId())).isZero();
    }

    @Test
    void replacingNeedsAnOperatorTheCurrentRevisionAndAnActiveSession() {
        String session = create("create", "Alpha").sessionId();
        assertCode(() -> host.api().replace(tenant, "reader", session, "reader", 1, text("Beta")),
                "session_operation_forbidden");
        assertThat(host.api().get(tenant, "reader", session).text()).isEqualTo("Alpha");
        assertCode(() -> host.api().get(tenant, "stranger", session), "session_not_found");
        assertCode(() -> host.api().replace(tenant, "stranger", session, "stranger", 1, text("Beta")),
                "session_not_found");
        var changed = replace(session, "change", 1, "Beta");
        assertCode(() -> replace(session, "stale", 1, "Gamma"), "additional_instructions_revision_conflict");
        assertThat(replace(session, "later", 2, "Gamma").revision()).isEqualTo(3);
        when(harness.supportsHostInstructions()).thenReturn(false);
        // A replay answers the revision and the text it saved, not the current ones.
        assertThat(replace(session, "change", 1, "Beta")).isEqualTo(changed);
        assertCode(() -> replace(session, "change", 1, "Gamma"), "idempotency_conflict");
        assertCode(() -> replace(session, "old-harness", 3, "Beta"), "unsupported_feature");
        assertCode(() -> submit(session, "old-harness-turn", "Beta"), "unsupported_feature");
        assertCode(() -> create("old-harness-create", "Beta"), "unsupported_feature");
        when(harness.supportsHostInstructions()).thenReturn(true);
        jdbc.update("UPDATE ma_session SET status='CLOSED' WHERE tenant_id=?", tenant);
        assertCode(() -> replace(session, "closed", 3, "Beta"), "session_not_active");
    }

    @Test
    void refusedTextsAreNeverRepeatedAndNeverCut() {
        var created = create("create", "Alpha");
        settle(created);
        String session = created.sessionId();
        String limit = "é".repeat(32_768);
        for (var refused : List.<List<Object>>of(
                List.of(json("null"), "invalid_request"),
                List.of(json("7"), "invalid_request"),
                List.of(json("[\"private\"]"), "invalid_request"),
                List.of(json("\"private\\ud800\""), "invalid_request"),
                List.of(text("private\0"), "invalid_request"),
                List.of(text(limit + "p"), "instructions_too_large"))) {
            JsonNode value = (JsonNode) refused.get(0);
            for (Runnable use : List.<Runnable>of(
                    () -> host.api().replace(tenant, "actor", session, "refused", 1, value),
                    () -> submitWith(session, "refused", value),
                    () -> createWith("refused", value))) {
                assertThatThrownBy(use::run)
                        .isInstanceOfSatisfying(ManagedAgentException.class,
                                error -> assertThat(error.getCode()).isEqualTo(refused.get(1)))
                        .hasMessageNotContaining("private");
            }
        }
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(new SessionInstructions(1, "Alpha"));
        assertThat(replace(session, "limit", 1, limit).text()).isEqualTo(limit);
        assertThat(frozen(submit(session, "limit", null))).isEqualTo(limit);
    }

    @Test
    void aWakeTurnKeepsItsFirstAnswer() {
        String session = create("create", "Alpha").sessionId();
        jdbc.update("UPDATE ma_session SET shell_environment_json='{\"PROJECT_ID\":\"alpha\"}',"
                + " shell_environment_revision=1 WHERE tenant_id=? AND session_id=?", tenant, session);
        // An older Harness bound the environment of this wake through its own query.
        in(() -> host.environments().bindWake(tenant, session, "wake-1", () -> {}));
        jdbc.update("UPDATE ma_session SET shell_environment_json='{\"PROJECT_ID\":\"beta\"}' WHERE tenant_id=?",
                tenant);
        var authorized = new AtomicInteger();
        var first = wake(session, "wake-1", authorized::incrementAndGet);
        assertThat(first.shellEnvironment()).containsExactlyEntriesOf(Map.of("PROJECT_ID", "alpha"));
        assertThat(text(session, first)).isEqualTo("Alpha");
        replace(session, "switch", 1, "Beta");
        assertThat(wake(session, "wake-1", authorized::incrementAndGet)).isEqualTo(first);
        assertThat(authorized).hasValue(2);
        // The longest input id that the route accepts.
        assertThat(text(session, wake(session, "w".repeat(256), () -> {}))).isEqualTo("Beta");
        assertThatThrownBy(() -> wake(session, "refused", () -> {
            throw new ManagedAgentException(409, "managed_session_writer_conflict", "stale");
        })).isInstanceOf(ManagedAgentException.class);

        String plain = create("plain", null).sessionId();
        assertThat(wake(plain, "wake", () -> {}).hostInstructionsRef()).isNull();
        replace(plain, "late", 0, "Beta");
        assertThat(wake(plain, "wake", () -> {}).hostInstructionsRef()).isNull();

        // While the feature is off a wake gets no text and nothing is recorded for it.
        host = host(false);
        assertThat(wake(session, "off", () -> {}).hostInstructionsRef()).isNull();
        host = host(true);
        assertThat(text(session, wake(session, "off", () -> {}))).isEqualTo("Beta");
    }

    @Test
    void aChildStartsFromTheTurnThatLaunchedIt() {
        var created = create("create", "Alpha");
        String parent = created.sessionId();
        settle(created);
        JsonNode launched = json.valueToTree(ref(submit(parent, "override", "Gamma")));
        CommandAdmission child = in(() -> host.service().createChildSession(tenant, parent, "run-1", "audit", "review",
                false, null, null, launched, null));
        assertThat(frozen(child)).isEqualTo("Gamma");
        assertThat(host.api().get(tenant, "actor", child.sessionId())).isEqualTo(new SessionInstructions(1, "Gamma"));
        assertThat(copies(child.sessionId())).isEqualTo(1);
        replace(parent, "switch", 1, "Beta");
        assertThat(frozen(child)).isEqualTo("Gamma");
        assertThat(in(() -> host.service().createChildSession(tenant, parent, "run-1", "audit", "review", false, null,
                null, launched, null)).sessionId()).isEqualTo(child.sessionId());
        assertCode(() -> replace(child.sessionId(), "child", 1, "Beta"), "unsupported_feature");
        assertThat(frozen(in(() -> host.service().createWorkflowChildSession(tenant, parent, "run-2", "workflow/audit",
                1, "a".repeat(64), "return 1;", null, null, launched, null)))).isEqualTo("Gamma");
        assertThat(frozen(in(() -> host.service().createChildSession(tenant, parent, "run-3", "audit", "review",
                false)))).isNull();
        host = host(false);
        CommandAdmission disabled = in(() -> host.service().createChildSession(tenant, parent, "run-4", "audit",
                "review", false, null, null, launched, null));
        assertThat(frozen(disabled)).isNull();
        assertThat(host.store().requireSession(tenant, disabled.sessionId()).hostInstructions()).isFalse();
    }

    protected final String tenant() {
        return tenant;
    }

    protected final CommandAdmission create(String key, String additional) {
        return createWith(key, additional == null ? null : text(additional));
    }

    private CommandAdmission createWith(String key, JsonNode additional) {
        return in(() -> host.service().createWorkspaceSession(tenant, "actor", key, "qwen-code", null, null, null, INPUT,
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, null, null, null, null, null,
                null, null, additional, null));
    }

    protected final CommandAdmission submit(String session, String key, String additional) {
        return submitWith(session, key, additional == null ? null : text(additional));
    }

    private CommandAdmission submitWith(String session, String key, JsonNode additional) {
        return in(() -> host.service().submitTurn(tenant, "actor", key, session, INPUT, null, additional, null));
    }

    protected final SessionInstructions replace(String session, String key, long revision, String additional) {
        return in(() -> host.api().replace(tenant, "actor", session, key, revision, text(additional)));
    }

    private TurnSettings wake(String session, String inputId, Runnable authorize) {
        return in(() -> host.settings().bindWake(tenant, session, inputId, false, authorize));
    }

    private ToolResultResourceRef ref(CommandAdmission admission) {
        var turn = host.store().findTurn(tenant, admission.sessionId(), admission.turnId()).orElseThrow();
        return host.store().findTurnSelection(tenant, admission.sessionId(), turn.promptId()).hostInstructions();
    }

    /** The text that the Harness gets for the Turn, or null. */
    protected final String frozen(CommandAdmission admission) {
        return text(admission.sessionId(), new TurnSettings(null, ref(admission), null, null, null));
    }

    private String text(String session, TurnSettings settings) {
        var ref = settings.hostInstructionsRef();
        if (ref == null) {
            return null;
        }
        byte[] bytes = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id=? AND session_id=?"
                + " AND resource_id=? AND kind=? AND sha256=?", byte[].class, tenant, session, ref.resourceId(),
                ref.kind(), ref.digest());
        assertThat(ref.byteLength()).isEqualTo(bytes.length);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private Integer copies(String session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE tenant_id=? AND session_id=? AND kind=?",
                Integer.class, tenant, session, "managed-host-instructions");
    }

    protected final void settle(CommandAdmission admission) {
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, admission.turnId());
    }

    private Fixture host(boolean enabled) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/host-instructions")));
        properties.setShellEnvironmentKeys(List.of("PROJECT_ID"));
        properties.setHostInstructionsEnabled(enabled);
        // A Session without a Workspace keeps its resources under this one, as the writer of its journal does.
        properties.getSessionStore().setWorkspaceId("default");
        var store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry,
                properties, new SdkHarnessRules());
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        var environments = new JdbcShellEnvironmentStore(jdbc, json, Clock.systemUTC(), registry, properties);
        var instructions = new JdbcHostInstructionsStore(jdbc, json, Clock.systemUTC(), registry, properties);
        return new Fixture(store, environments, new JdbcTurnSettingsStore(environments, instructions,
                new JdbcDisabledSkillsStore(jdbc, json, Clock.systemUTC(), registry, properties), null), service,
                new SessionHostInstructionsService(service, instructions, harness, new RequestDigests()));
    }

    private void grant(String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,?)",
                tenant, actor.getBytes(StandardCharsets.UTF_8), role);
    }

    protected final <T> T in(Supplier<T> action) {
        var transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        return transaction.execute(status -> action.get());
    }

    private static JsonNode text(String value) {
        return TextNode.valueOf(value);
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
