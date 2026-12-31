package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore.SessionDisabledSkills;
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
import com.alibaba.qwen.code.managedagent.session.SessionDisabledSkillsService;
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
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** See docs/design/2026-12-30-managed-disabled-skills.md. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:disabled-skills;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedDisabledSkillsAdmissionTest {
    private static final List<InputBlock> INPUT = List.of(new InputBlock("input_text", "go"));
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    private String tenant;
    private HarnessConnector harness;
    private Fixture host;

    private record Fixture(ManagedAgentStore store, JdbcTurnSettingsStore settings, ManagedAgentService service,
            SessionDisabledSkillsService api) { }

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
        when(harness.supportsDisabledSkills()).thenReturn(true);
        host = host(true);
    }

    @Test
    void everyTurnKeepsTheListOfItsAdmission() {
        var created = create("create", "loop", "data-tools:export", "loop");
        String session = created.sessionId();
        assertThat(frozen(created)).containsExactly("data-tools:export", "loop");
        settle(created);
        // The list of a Turn replaces the Session's list.
        var override = submit(session, "override", "review");
        assertThat(frozen(override)).containsExactly("review");
        assertThat(replace(session, "switch", 1, "b", "a")).isEqualTo(skills(2, "a", "b"));
        assertThat(frozen(override)).containsExactly("review");
        settle(override);
        var next = submit(session, "next", (String[]) null);
        assertThat(frozen(next)).containsExactly("a", "b");
        settle(next);
        var none = submit(session, "none");
        assertThat(frozen(none)).isNull();
        settle(none);
        assertThat(replace(session, "clear", 2)).isEqualTo(skills(3));
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(skills(3));
        assertThat(frozen(submit(session, "cleared", (String[]) null))).isNull();
        assertThat(host.store().requireSession(tenant, session).disabledSkills()).isTrue();
    }

    @Test
    void aSessionWithoutAWorkspaceTakesAListToo() {
        Supplier<CommandAdmission> create = () -> in(() -> host.service().createSession(tenant, "actor", "create",
                "qwen-code", null, null, null, INPUT, null, null, null, null, names("loop")));
        var created = create.get();
        assertThat(frozen(created)).containsExactly("loop");
        assertThat(create.get().turnId()).isEqualTo(created.turnId());
        assertCode(() -> host.api().get(tenant, "stranger", created.sessionId()), "session_not_found");
        assertThat(replace(created.sessionId(), "switch", 1, "review").revision()).isEqualTo(2);
        settle(created);
        assertThat(frozen(submit(created.sessionId(), "next", (String[]) null))).containsExactly("review");
    }

    @Test
    void theOperatorTurnsTheFeatureOffForLaterTurns() {
        var created = create("create", "loop");
        settle(created);
        String session = created.sessionId();
        host = host(false);
        var off = submit(session, "off", (String[]) null);
        assertThat(frozen(off)).isNull();
        settle(off);
        assertThat(frozen(created)).containsExactly("loop");
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(skills(1, "loop"));
        assertCode(() -> replace(session, "off", 1, "review"), "unsupported_feature");
        assertCode(() -> submit(session, "off-override", "review"), "unsupported_feature");
        assertCode(() -> submit(session, "off-none"), "unsupported_feature");
        assertCode(() -> create("off", "loop"), "unsupported_feature");
        host = host(true);
        assertThat(frozen(submit(session, "on", (String[]) null))).containsExactly("loop");
    }

    @Test
    void callersWithoutAListStoreNothingAndKeepTheirIdempotencyKeys() {
        host = host(false);
        var plain = create("plain", (String[]) null);
        assertThat(host.store().requireSession(tenant, plain.sessionId()).disabledSkills()).isFalse();
        host = host(true);
        // The same request before and after the operator turned the feature on; an empty list is the same creation.
        assertThat(create("plain", (String[]) null).turnId()).isEqualTo(plain.turnId());
        assertThat(create("plain").turnId()).isEqualTo(plain.turnId());
        assertCode(() -> create("plain", "loop"), "idempotency_conflict");
        settle(plain);
        var turn = submit(plain.sessionId(), "turn", (String[]) null);
        assertThat(submit(plain.sessionId(), "turn", (String[]) null).turnId()).isEqualTo(turn.turnId());
        // For a Turn an empty list means none, which omission does not.
        assertCode(() -> submit(plain.sessionId(), "turn"), "idempotency_conflict");
        settle(turn);
        var listed = submit(plain.sessionId(), "listed", "a", "b");
        assertThat(submit(plain.sessionId(), "listed", "b", "a", "b").turnId()).isEqualTo(listed.turnId());
        assertThat(host.api().get(tenant, "actor", plain.sessionId())).isEqualTo(skills(0));
    }

    @Test
    void replacingNeedsAnOperatorTheCurrentRevisionAndAnActiveSession() {
        String session = create("create", "loop").sessionId();
        assertCode(() -> host.api().replace(tenant, "reader", session, "reader", 1, names("review")),
                "session_operation_forbidden");
        assertThat(host.api().get(tenant, "reader", session)).isEqualTo(skills(1, "loop"));
        assertCode(() -> host.api().get(tenant, "stranger", session), "session_not_found");
        assertCode(() -> host.api().replace(tenant, "stranger", session, "stranger", 1, names("review")),
                "session_not_found");
        var changed = replace(session, "change", 1, "review");
        assertCode(() -> replace(session, "stale", 1, "export"), "disabled_skills_revision_conflict");
        assertThat(replace(session, "later", 2, "export").revision()).isEqualTo(3);
        when(harness.supportsDisabledSkills()).thenReturn(false);
        // A replay answers the revision and the list it saved, not the current ones.
        assertThat(replace(session, "change", 1, "review")).isEqualTo(changed);
        assertCode(() -> replace(session, "change", 1, "export"), "idempotency_conflict");
        assertCode(() -> replace(session, "old-harness", 3, "review"), "unsupported_feature");
        assertCode(() -> submit(session, "old-harness-turn", "review"), "unsupported_feature");
        assertCode(() -> create("old-harness-create", "review"), "unsupported_feature");
        when(harness.supportsDisabledSkills()).thenReturn(true);
        jdbc.update("UPDATE ma_session SET status='CLOSED' WHERE tenant_id=?", tenant);
        assertCode(() -> replace(session, "closed", 3, "review"), "session_not_active");
    }

    @Test
    void refusesInvalidListsWithoutRepeatingThem() {
        var created = create("create", "loop");
        settle(created);
        String session = created.sessionId();
        String[] most = IntStream.range(0, 128).mapToObj(index -> "s%03d".formatted(index) + "x".repeat(60))
                .toArray(String[]::new);
        for (JsonNode refused : List.of(json("null"), json("\"private\""), json("{\"private\":true}"),
                json("[\"private\",null]"), json("[\"private\",7]"), names(""), names("private name"),
                names("private/name"), names("private" + "é".repeat(61)),
                json.valueToTree(Collections.nCopies(129, "private")),
                json.valueToTree(IntStream.range(0, 65).mapToObj(index -> "private%02d".formatted(index)
                        + "x".repeat(118)).toList()))) {
            for (Runnable use : List.<Runnable>of(
                    () -> host.api().replace(tenant, "actor", session, "refused", 1, refused),
                    () -> submitWith(session, "refused", refused),
                    () -> createWith("refused", refused))) {
                assertThatThrownBy(use::run)
                        .isInstanceOfSatisfying(ManagedAgentException.class,
                                error -> assertThat(error.getCode()).isEqualTo("invalid_request"))
                        .hasMessageNotContaining("private");
            }
        }
        assertThat(host.api().get(tenant, "actor", session)).isEqualTo(skills(1, "loop"));
        assertThat(replace(session, "limit", 1, most).names()).containsExactly(most);
        assertThat(replace(session, "longest", 2, "é".repeat(64)).names()).containsExactly("é".repeat(64));
        assertThat(frozen(submit(session, "limit", most))).containsExactly(most);
    }

    @Test
    void aWakeTurnKeepsItsFirstAnswer() {
        String session = create("create", "loop").sessionId();
        assertThat(wake(session, "wake-1")).containsExactly("loop");
        replace(session, "switch", 1, "review");
        assertThat(wake(session, "wake-1")).containsExactly("loop");
        // The longest input id that the route accepts.
        assertThat(wake(session, "w".repeat(256))).containsExactly("review");

        String plain = create("plain", (String[]) null).sessionId();
        assertThat(wake(plain, "wake")).isNull();
        replace(plain, "late", 0, "review");
        assertThat(wake(plain, "wake")).isNull();

        // While the feature is off a wake gets no list and nothing is recorded for it.
        host = host(false);
        assertThat(wake(session, "off")).isNull();
        host = host(true);
        assertThat(wake(session, "off")).containsExactly("review");
    }

    @Test
    void aChildStartsFromTheTurnThatLaunchedIt() {
        var created = create("create", "loop");
        String parent = created.sessionId();
        settle(created);
        JsonNode launched = json.valueToTree(frozen(submit(parent, "override", "review")));
        Supplier<CommandAdmission> launch = () -> in(() -> host.service().createChildSession(tenant, parent, "run-1",
                "audit", "review", false, null, null, null, launched));
        CommandAdmission child = launch.get();
        assertThat(frozen(child)).containsExactly("review");
        assertThat(host.api().get(tenant, "actor", child.sessionId())).isEqualTo(skills(1, "review"));
        replace(parent, "switch", 1, "export");
        assertThat(launch.get().sessionId()).isEqualTo(child.sessionId());
        assertCode(() -> replace(child.sessionId(), "child", 1, "export"), "unsupported_feature");
        assertThat(frozen(in(() -> host.service().createWorkflowChildSession(tenant, parent, "run-2", "workflow/audit",
                1, "a".repeat(64), "return 1;", null, null, null, launched)))).containsExactly("review");
        assertThat(frozen(in(() -> host.service().createChildSession(tenant, parent, "run-3", "audit", "review",
                false)))).isNull();
        host = host(false);
        CommandAdmission disabled = in(() -> host.service().createChildSession(tenant, parent, "run-4", "audit",
                "review", false, null, null, null, launched));
        assertThat(frozen(disabled)).isNull();
        assertThat(host.store().requireSession(tenant, disabled.sessionId()).disabledSkills()).isFalse();
    }

    /** No array leaves the field out; an empty one sends an empty list. */
    protected final CommandAdmission create(String key, String... names) {
        return createWith(key, names(names));
    }

    private CommandAdmission createWith(String key, JsonNode names) {
        return in(() -> host.service().createWorkspaceSession(tenant, "actor", key, "qwen-code", null, null, null, INPUT,
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, null, null, null, null, null,
                null, null, null, names));
    }

    protected final CommandAdmission submit(String session, String key, String... names) {
        return submitWith(session, key, names(names));
    }

    private CommandAdmission submitWith(String session, String key, JsonNode names) {
        return in(() -> host.service().submitTurn(tenant, "actor", key, session, INPUT, null, null, names));
    }

    protected final SessionDisabledSkills replace(String session, String key, long revision, String... names) {
        return in(() -> host.api().replace(tenant, "actor", session, key, revision, names(names)));
    }

    private List<String> wake(String session, String inputId) {
        return in(() -> host.settings().bindWake(tenant, session, inputId, false, () -> {})).disabledSkills();
    }

    /** The list that the Harness gets for the Turn, or null. */
    protected final List<String> frozen(CommandAdmission admission) {
        var turn = host.store().findTurn(tenant, admission.sessionId(), admission.turnId()).orElseThrow();
        return host.store().findTurnSelection(tenant, admission.sessionId(), turn.promptId()).disabledSkills();
    }

    protected static SessionDisabledSkills skills(long revision, String... names) {
        return new SessionDisabledSkills(revision, List.of(names));
    }

    protected final void settle(CommandAdmission admission) {
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, admission.turnId());
    }

    private Fixture host(boolean enabled) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/disabled-skills")));
        properties.setSkillDisablingEnabled(enabled);
        var store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry,
                properties, new SdkHarnessRules());
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        var skills = new JdbcDisabledSkillsStore(jdbc, json, Clock.systemUTC(), registry, properties);
        return new Fixture(store, new JdbcTurnSettingsStore(
                new JdbcShellEnvironmentStore(jdbc, json, Clock.systemUTC(), registry, properties),
                new JdbcHostInstructionsStore(jdbc, json, Clock.systemUTC(), registry, properties), skills, null), service,
                new SessionDisabledSkillsService(service, skills, harness, new RequestDigests()));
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

    private JsonNode names(String... names) {
        return names == null ? null : json.valueToTree(names);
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
