package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnSettings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelReasoning;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.ReasoningDeclaration;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTurnSettingsStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore.CatalogEntry;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Snapshot;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** Both catalogs are empty unless a test publishes one. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:direct-model;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedDirectModelSelectionTest {
    private static final ReasoningDeclaration TIERED = new ReasoningDeclaration(
            "dashscope-effort", List.of("low", "high"), "high", null);
    private static final ReasoningDeclaration TOGGLE = new ReasoningDeclaration(
            "dashscope-thinking", null, null, null);
    private static final ReasoningDeclaration ALWAYS_ON = new ReasoningDeclaration(
            "qwen-chat-template", null, null, false);
    private static final DirectModelSelection PLAIN = new DirectModelSelection("model-a", null, null, null);
    private static final DirectModelSelection EFFORT = new DirectModelSelection("model-b", 32_768L, "low", TIERED);

    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private ManagedModelCatalogStore catalogs;
    @Autowired private JdbcTurnSettingsStore settings;
    private final RequestDigests digests = new RequestDigests();
    private String tenant;
    private ManagedAgentProperties properties;
    private ManagedAgentStore store;
    private ManagedAgentService service;
    private HarnessConnector harness;

    @BeforeEach
    void setUp() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant("alice", "OWNER");
        grant("bob", "OPERATOR");
        grant("reader", "READER");
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/direct-model")));
        store = store();
        harness = mock(HarnessConnector.class);
        when(harness.supportsModelSelection()).thenReturn(true);
        when(harness.supportsHostModelCatalog()).thenReturn(true);
        when(harness.supportsReasoningEffort()).thenReturn(true);
        when(harness.supportsModelReasoning()).thenReturn(true);
        when(harness.supportsContextCompression()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        service = service(store);
    }

    @Test
    void selectsAndSwitchesModelsWithoutACatalogAndFreezesEachTurn() {
        assertThat(service.queryWebShellSessionOptions(tenant, "alice", "qwen-code").models()).isEmpty();
        var created = create("alice", "create", PLAIN, "first");
        String session = created.sessionId();
        var first = new TurnModelSelection("model-a", 1, null, null, null, true, null);
        assertThat(turnModel(session, created.turnId())).isEqualTo(first);
        assertThat(store.findSessionModelSnapshot(tenant, session)).isEqualTo(first);
        assertThat(grantActor(session)).isEqualTo("alice");

        // The change applies from the next Turn, also while this one is still active.
        assertThat(change("alice", session, "to-b", EFFORT, 1).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-b", 2, "low"));
        complete(created.turnId());
        String second = turn("alice", session, "turn-2");
        complete(second);
        change("alice", session, "off", new DirectModelSelection("model-b", 32_768L, "none", TIERED), 2);
        String third = turn("alice", session, "turn-3");
        complete(third);
        change("alice", session, "back-to-a", PLAIN, 3);
        String fourth = turn("alice", session, "turn-4");

        assertThat(turnModel(session, created.turnId())).isEqualTo(first);
        assertThat(turnModel(session, second)).isEqualTo(
                new TurnModelSelection("model-b", 2, "low", 32_768L, List.of("low", "high"), true, TIERED));
        assertThat(turnModel(session, third)).isEqualTo(
                new TurnModelSelection("model-b", 3, "none", 32_768L, List.of("low", "high"), true, TIERED));
        assertThat(turnModel(session, fourth)).isEqualTo(
                new TurnModelSelection("model-a", 4, null, null, null, true, null));
        assertThat(jdbc.queryForObject("SELECT model_reasoning FROM ma_turn WHERE tenant_id=? AND turn_id=?",
                String.class, tenant, second)).isEqualTo(
                "{\"profile\":\"dashscope-effort\",\"efforts\":[\"low\",\"high\"],\"defaultEffort\":\"high\"}");
    }

    @Test
    void readsBackThinkingOffAndSendsTheDeclarationToCompression() {
        var off = new DirectModelSelection("toggle", 8_192L, "none", TOGGLE);
        String session = create("alice", "create", off, null).sessionId();
        assertThat(service.getWebShellSession(tenant, "alice", session).modelSelection())
                .isEqualTo(new WebShellModelSelection("toggle", 1, "none"));
        var compression = tx(() -> store.beginContextCompression(
                tenant, session, "alice", "actor-digest", "compress", "digest", 0L, true));
        assertThat(store.contextCompressionRequest(tenant, session, compression.operation().operationId()))
                .containsEntry("modelSelection", Map.of("modelId", "toggle", "revision", 1,
                        "reasoningEffort", "none", "contextWindowSize", 8_192, "hostCatalog", true,
                        "reasoning", Map.of("profile", "dashscope-thinking")));
    }

    @Test
    void onlyTheGrantedActorStartsNewWork() {
        var created = create("alice", "create", PLAIN, "first");
        String session = created.sessionId();
        complete(created.turnId());
        var messages = messages();

        assertCode(() -> turn("bob", session, "bob-1"), "model_unavailable");
        assertCode(() -> tx(() -> store.beginContextCompression(
                tenant, session, "bob", "actor-digest", "bob-compress", "digest", 0L, true)), "model_unavailable");
        assertCode(() -> command(messages, "bob", session, "bob-submit", submit("hi")), "model_unavailable");
        var queued = command(messages, "alice", session, "alice-submit", submit("hi")).messages().getFirst();
        assertCode(() -> command(messages, "bob", session, "bob-edit",
                new Command("edit", queued.id(), queued.revision(), text("mine"))), "model_unavailable");
        assertThat(messages.queryMessages(tenant, "alice", session).messages()).containsExactly(queued);

        // The next selection moves the grant. Removing a message never needs one.
        change("bob", session, "bob-select", EFFORT, 1);
        assertThat(grantActor(session)).isEqualTo("bob");
        assertCode(() -> command(messages, "alice", session, "alice-late", submit("again")), "model_unavailable");
        assertThat(command(messages, "alice", session, "alice-submit", submit("hi")).messages()).containsExactly(queued);
        assertThat(command(messages, "alice", session, "alice-withdraw",
                new Command("withdraw", queued.id(), queued.revision(), null)).messages()).isEmpty();
        String bobs = turn("bob", session, "bob-2");
        assertThat(turnModel(session, bobs).modelId()).isEqualTo("model-b");
        complete(bobs);
        assertCode(() -> turn("alice", session, "alice-2"), "model_unavailable");

        // Another Session of the same tenant is not affected.
        assertThat(turnModel(session, created.turnId()).modelId()).isEqualTo("model-a");
        var other = create("alice", "other", PLAIN, "other");
        assertThat(turnModel(other.sessionId(), other.turnId()).modelId()).isEqualTo("model-a");
    }

    @Test
    void catalogsNeitherLimitADirectSelectionNorInheritItsGrant() {
        String session = create("alice", "create", EFFORT, null).sessionId();
        catalogs.putCatalog(tenant, null, List.of(new CatalogEntry("published", "Published", 65_536L, null, null)));
        String first = turn("alice", session, "turn-1");
        assertThat(turnModel(session, first).modelId()).isEqualTo("model-b");
        complete(first);

        tx(() -> service.changeWebShellSessionModel(tenant, "bob", session, "pick", "published", 1));
        assertThat(jdbc.queryForMap("SELECT model_reasoning, model_grant_actor_key FROM ma_session"
                + " WHERE tenant_id=? AND session_id=?", tenant, session))
                .containsEntry("model_reasoning", null).containsEntry("model_grant_actor_key", null);
        String second = turn("alice", session, "turn-2");
        assertThat(turnModel(session, second)).isEqualTo(
                new TurnModelSelection("published", 2, null, 65_536L, null, true, null));
        complete(second);
        catalogs.putCatalog(tenant, 1L, List.of());
        assertCode(() -> turn("alice", session, "turn-3"), "model_unavailable");
        change("alice", session, "direct-again", PLAIN, 2);
        assertThat(turnModel(session, turn("alice", session, "turn-4")).modelId()).isEqualTo("model-a");
    }

    @Test
    void replaysBeforeEveryCheckAndKeepsOtherDigests() {
        var created = create("alice", "create", EFFORT, "first");
        String session = created.sessionId();
        complete(created.turnId());
        change("alice", session, "change", PLAIN, 1);
        when(harness.supportsModelReasoning()).thenReturn(false);
        when(harness.supportsHostModelCatalog()).thenReturn(false);
        assertThat(create("alice", "create", EFFORT, "first").sessionId()).isEqualTo(session);
        var replay = change("alice", session, "change", PLAIN, 1);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.modelSelection()).isEqualTo(new WebShellModelSelection("model-a", 2));
        when(harness.supportsHostModelCatalog()).thenReturn(true);

        assertCode(() -> create("alice", "create", PLAIN, "first"), "idempotency_conflict");
        assertCode(() -> change("alice", session, "change", new DirectModelSelection("model-a", 1L, null, null), 1),
                "idempotency_conflict");
        // The same model from a catalog is a different request.
        assertCode(() -> tx(() -> service.changeWebShellSessionModel(tenant, "alice", session, "change", "model-a", 1)),
                "idempotency_conflict");

        catalogs.putCatalog(tenant, null, List.of(new CatalogEntry("model-a", "A", null, null, null)));
        tx(() -> service.changeWebShellSessionModel(tenant, "alice", session, "catalog", "model-a", 2));
        assertThat(jdbc.queryForObject("SELECT request_digest FROM ma_request_receipt WHERE tenant_id=?"
                + " AND idempotency_key='catalog'", String.class, tenant)).isEqualTo(digests.digest(
                Map.of("sessionId", session, "modelId", "model-a", "expectedRevision", 2L)));
        create("alice", "catalog-create", "model-a", null, null, null);
        Map<String, Object> creation = new HashMap<>(Map.of("agentId", "qwen-code", "input", List.of(),
                "workspace", Map.of("workspaceId", "ws", "cwdRelative", "."), "modelId", "model-a"));
        creation.put("title", null);
        assertThat(jdbc.queryForList("SELECT request_digest FROM ma_request_receipt WHERE tenant_id=?"
                + " AND idempotency_key='catalog-create'", String.class, tenant)).contains(digests.digest(creation));
    }

    @Test
    void refusesWithoutStoringAnything() {
        for (Runnable unsupported : List.<Runnable>of(
                () -> when(harness.supportsModelSelection()).thenReturn(false),
                () -> when(harness.supportsHostModelCatalog()).thenReturn(false),
                () -> when(harness.supportsReasoningEffort()).thenReturn(false),
                () -> when(harness.supportsModelReasoning()).thenReturn(false),
                () -> {
                    properties.getHarness().setWorkspaceFilesEnabled(false);
                    service = service(store());
                })) {
            setUp();
            String session = create("alice", "plain", null, null).sessionId();
            unsupported.run();
            assertCode(() -> create("alice", "create", EFFORT, null), "unsupported_feature");
            assertCode(() -> change("alice", session, "change", EFFORT, 0), "unsupported_feature");
            assertThat(store.findSessionModelSnapshot(tenant, session)).isNull();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                    .isEqualTo(1);
        }
        setUp();
        when(harness.supportsReasoningEffort()).thenReturn(false);
        when(harness.supportsModelReasoning()).thenReturn(false);
        String session = create("alice", "no-reasoning", PLAIN, null).sessionId();
        assertCode(() -> change("reader", session, "reader", EFFORT, 1), "session_operation_forbidden");
        assertCode(() -> change("stranger", session, "stranger", EFFORT, 1), "session_not_found");
        assertCode(() -> change("alice", session, "stale", PLAIN, 0), "model_selection_conflict");
        assertThat(store.findSessionModelSnapshot(tenant, session).revision()).isEqualTo(1);

        var config = SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai", "model", "m",
                "base_url", "https://models.example/v1", "api_key", "synthetic")));
        assertCode(() -> create("alice", "with-id", "model-a", null, null, PLAIN), "invalid_model_selection");
        assertCode(() -> create("alice", "with-effort", null, "low", null, PLAIN), "invalid_model_selection");
        assertCode(() -> create("alice", "with-config", null, null, config, PLAIN), "invalid_model_selection");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                .isEqualTo(1);
        jdbc.update("UPDATE ma_session SET model_id=NULL, model_revision=0, is_host_catalog_model=0,"
                + " model_config_digest='sha256', model_config_key_id='key', model_config_ciphertext='secret'"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        assertCode(() -> change("alice", session, "immutable", PLAIN, 0), "model_config_immutable");
    }

    @Test
    void invalidValuesCannotBeBuilt() {
        String limit = "m".repeat(128);
        assertThat(new DirectModelSelection(limit, 9_007_199_254_740_991L, null, null).modelId()).isEqualTo(limit);
        for (String modelId : new String[] {null, "", " ", "a\nb", limit + "m"}) {
            assertCode(() -> new DirectModelSelection(modelId, null, null, null), "invalid_model_selection");
        }
        for (long window : new long[] {0, -1, 9_007_199_254_740_992L}) {
            assertCode(() -> new DirectModelSelection("m", window, null, null), "invalid_model_selection");
        }
        assertCode(() -> new DirectModelSelection("m", null, "minimal", TIERED), "invalid_reasoning_effort");
        var alwaysOn = new ReasoningDeclaration("openai-effort", List.of("low"), "low", false);
        assertCode(() -> new DirectModelSelection("m", null, "low", null), "unsupported_reasoning_effort");
        assertCode(() -> new DirectModelSelection("m", null, "none", null), "unsupported_reasoning_effort");
        assertCode(() -> new DirectModelSelection("m", null, "none", alwaysOn), "unsupported_reasoning_effort");
        assertCode(() -> new DirectModelSelection("m", null, "medium", TIERED), "unsupported_reasoning_effort");
        assertCode(() -> new DirectModelSelection("m", null, "low", TOGGLE), "unsupported_reasoning_effort");

        for (String profile : List.of("openai-effort", "dashscope-effort", "openai-reasoning", "deepseek-openai")) {
            assertThat(new ReasoningDeclaration(profile, List.of("max"), "max", null).supports("none")).isTrue();
            assertDeclarationRefused(profile, null, null, null);
            assertDeclarationRefused(profile, List.of(), null, null);
            assertDeclarationRefused(profile, List.of("low"), null, null);
            assertDeclarationRefused(profile, List.of("low"), "high", null);
            assertDeclarationRefused(profile, List.of("low", "low"), "low", null);
            assertDeclarationRefused(profile, List.of("low", "none"), "low", null);
            assertDeclarationRefused(profile, List.of("low"), "low", true);
        }
        for (String profile : List.of("dashscope-thinking", "qwen-chat-template")) {
            assertThat(new ReasoningDeclaration(profile, null, null, null).supports("none")).isTrue();
            assertDeclarationRefused(profile, List.of("low"), "low", null);
            assertDeclarationRefused(profile, null, "low", null);
        }
        assertDeclarationRefused(null, null, null, null);
        assertDeclarationRefused("gemini-thinking", null, null, null);
    }

    @Test
    void aChildRunsWithTheSelectionOfTheTurnThatLaunchedIt() throws Exception {
        var created = create("alice", "create", new DirectModelSelection("model-b", 32_768L, "none", TIERED), "first");
        String session = created.sessionId();
        String prompt = store.findTurn(tenant, session, created.turnId()).orElseThrow().promptId();
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        change("alice", session, "later", PLAIN, 1);

        String pins = "\"authType\":\"openai\",\"endpointDigest\":\"" + "a".repeat(64)
                + "\",\"providerPin\":\"" + "b".repeat(64) + "\"";
        assertThat(child(session, prompt, "inherit", "model-b", "{" + pins + "}")).isEqualTo(
                new TurnModelSelection("model-b", 1, "none", 32_768L, List.of("low", "high"), true, TIERED));
        // An agent with its own model keeps the declaration of the model it was launched from.
        String originPins = "{" + pins + ",\"origin\":{\"modelId\":\"model-b\"," + pins + "}}";
        assertThat(child(session, prompt, "own-model", "agent-model", originPins)).isEqualTo(
                new TurnModelSelection("agent-model", 1, "none", null, null, false, TIERED));
    }

    @Test
    void aCompressedChildUsesWhatTheCatalogSaysNow() throws Exception {
        var created = create("alice", "create", new DirectModelSelection("model-b", 32_768L, "none", TIERED), "first");
        String session = created.sessionId();
        String prompt = store.findTurn(tenant, session, created.turnId()).orElseThrow().promptId();
        change("alice", session, "low", EFFORT, 1);
        complete(created.turnId());
        String lowPrompt = store.findTurn(tenant, session, turn("alice", session, "low")).orElseThrow().promptId();
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        String pins = "\"authType\":\"openai\",\"endpointDigest\":\"" + "a".repeat(64)
                + "\",\"providerPin\":\"" + "b".repeat(64) + "\"";
        child(session, prompt, "inherit", "model-b", "{" + pins + "}");
        child(session, lowPrompt, "own-model", "agent-model",
                "{" + pins + ",\"origin\":{\"modelId\":\"model-b\"," + pins + "}}");

        // Without the grant of its parent, the inherited "off" needs a catalog entry that allows it.
        publish(null, new CatalogEntry("model-b", "B", 65_536L, List.of("low"), null),
                new CatalogEntry("agent-model", "Agent", null, List.of("low"), null));
        assertCode(() -> compressChild("model-b"), "model_unavailable");
        // The inherited declaration describes the parent's model, so it is not sent for the agent's model.
        assertThat(compressChild("agent-model")).isEqualTo(Map.of("modelId", "agent-model", "revision", 1,
                "reasoningEffort", "low", "reasoningEfforts", List.of("low"), "hostCatalog", true));

        publish(1L, new CatalogEntry("model-b", "B", 65_536L, null, null, TOGGLE));
        assertThat(compressChild("model-b")).isEqualTo(Map.of("modelId", "model-b", "revision", 1,
                "reasoningEffort", "none", "contextWindowSize", 65_536, "hostCatalog", true,
                "reasoning", Map.of("profile", "dashscope-thinking")));
    }

    @Test
    void aCatalogOffersThinkingOffOnlyForModelsThatDeclareIt() {
        publish(null, new CatalogEntry("tiered", "Tiered", 32_768L, null, null, TIERED),
                new CatalogEntry("toggle", "Toggle", null, null, null, TOGGLE),
                new CatalogEntry("always", "Always", null, null, null, ALWAYS_ON),
                new CatalogEntry("plain", "Plain", null, List.of("low"), null));
        var plain = new WebShellModelOption("plain", "Plain", List.of("low"));
        assertThat(service.queryWebShellSessionOptions(tenant, "bob", "qwen-code").models()).containsExactly(
                new WebShellModelOption("tiered", "Tiered", List.of("low", "high"), 32_768L,
                        new WebShellModelReasoning(true, false, "high")),
                new WebShellModelOption("toggle", "Toggle", null, null, new WebShellModelReasoning(true, true, null)),
                new WebShellModelOption("always", "Always", null, null, new WebShellModelReasoning(false, true, null)),
                plain);

        String session = create("bob", "create", "tiered", "none", null, null).sessionId();
        assertThat(service.getWebShellSession(tenant, "bob", session).modelSelection())
                .isEqualTo(new WebShellModelSelection("tiered", 1, "none"));
        assertThat(grantActor(session)).isNull();
        // Every actor who sees the model can use the selection.
        String first = turn("alice", session, "turn-1");
        complete(first);
        assertThat(turnModel(session, first)).isEqualTo(
                new TurnModelSelection("tiered", 1, "none", 32_768L, List.of("low", "high"), true, TIERED));
        assertThat(pick("bob", session, "toggle-off", "toggle", "none", 1).modelSelection())
                .isEqualTo(new WebShellModelSelection("toggle", 2, "none"));

        for (String model : List.of("always", "plain")) {
            assertCode(() -> create("bob", "off-" + model, model, "none", null, null), "unsupported_reasoning_effort");
            assertCode(() -> pick("bob", session, "off-" + model, model, "none", 2), "unsupported_reasoning_effort");
        }
        assertCode(() -> create("bob", "tier", "toggle", "low", null, null), "unsupported_reasoning_effort");
        assertCode(() -> create("bob", "unknown", "tiered", "minimal", null, null), "invalid_reasoning_effort");
        assertCode(() -> pick("bob", session, "unknown", "tiered", "minimal", 2), "invalid_reasoning_effort");

        // An older Harness is not offered a declared model and never receives one.
        when(harness.supportsModelReasoning()).thenReturn(false);
        assertThat(service.queryWebShellSessionOptions(tenant, "bob", "qwen-code").models()).containsExactly(plain);
        assertThat(service.queryWebShellSessionModels(tenant, "bob", session).models()).containsExactly(plain);
        assertCode(() -> create("bob", "old", "tiered", null, null, null), "unsupported_feature");
        assertCode(() -> pick("bob", session, "old", "tiered", null, 2), "unsupported_feature");
        assertThat(pick("bob", session, "toggle-off", "toggle", "none", 1).replayed()).isTrue();
        assertThat(store.findSessionModelSnapshot(tenant, session).revision()).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                .isEqualTo(1);
        assertThat(pick("bob", session, "plain", "plain", "low", 2).replayed()).isFalse();
    }

    @Test
    void aRepublishedDeclarationAppliesToNewWorkOnly() {
        var undeclared = new CatalogEntry("model", "Model", null, List.of("low", "high"), null);
        publish(null, undeclared);
        String session = create("alice", "create", "model", "low", null, null).sessionId();
        String first = turn("alice", session, "turn-1");
        complete(first);
        publish(1L, new CatalogEntry("model", "Model", null, null, null, TIERED));
        String second = turn("alice", session, "turn-2");
        complete(second);
        pick("alice", session, "off", "model", "none", 1);
        String third = turn("alice", session, "turn-3");
        complete(third);

        publish(2L, new CatalogEntry("model", "Model", null, null, null, ALWAYS_ON));
        assertCode(() -> turn("alice", session, "refused"), "model_unavailable");
        publish(3L, undeclared);
        assertCode(() -> turn("alice", session, "refused"), "model_unavailable");
        assertCode(() -> compress(session), "model_unavailable");
        assertThat(turnModel(session, first).reasoning()).isNull();
        assertThat(turnModel(session, second)).isEqualTo(
                new TurnModelSelection("model", 1, "low", null, List.of("low", "high"), true, TIERED));
        assertThat(turnModel(session, third)).isEqualTo(
                new TurnModelSelection("model", 2, "none", null, List.of("low", "high"), true, TIERED));

        // Removing a declaration clears it from the Session, and a new one is stored and sent as it is.
        pick("alice", session, "low", "model", "low", 2);
        publish(4L, new CatalogEntry("model", "Model", null, null, null, TIERED));
        complete(turn("alice", session, "turn-4"));
        assertThat(store.findSessionModelSnapshot(tenant, session).reasoning()).isEqualTo(TIERED);
        publish(5L, undeclared);
        String fifth = turn("alice", session, "turn-5");
        complete(fifth);
        assertThat(turnModel(session, fifth).reasoning()).isNull();
        assertThat(store.findSessionModelSnapshot(tenant, session).reasoning()).isNull();
        pick("alice", session, "default", "model", null, 3);
        publish(6L, new CatalogEntry("model", "Model", null, null, null, ALWAYS_ON));
        assertThat(compress(session)).isEqualTo(Map.of("modelId", "model", "revision", 4, "hostCatalog", true,
                "reasoning", Map.of("profile", "qwen-chat-template", "canDisable", false)));
        assertThat(store.findSessionModelSnapshot(tenant, session).reasoning()).isEqualTo(ALWAYS_ON);
    }

    @Test
    void aWakeTurnKeepsTheModelOfItsFirstRead() {
        String session = create("alice", "create", null, null).sessionId();
        var nothing = new TurnSettings(null, null, null, null, null);
        assertThat(wake(session, "loop:none")).isEqualTo(nothing);
        change("alice", session, "to-b", EFFORT, 0);
        Map<String, Object> modelB = Map.of("modelId", "model-b", "revision", 1L, "reasoningEffort", "low",
                "contextWindowSize", 32_768L, "reasoningEfforts", List.of("low", "high"), "hostCatalog", true,
                "reasoning", TIERED.wireValue());
        assertThat(wake(session, "loop:b").modelSelection()).isEqualTo(modelB);
        // An older Harness does not ask, so nothing is recorded for its Turn.
        assertThat(settings.bindWake(tenant, session, "loop:later", false, () -> {})).isEqualTo(nothing);
        change("bob", session, "to-a", PLAIN, 1);

        assertThat(wake(session, "loop:none")).isEqualTo(nothing);
        assertThat(wake(session, "loop:b").modelSelection()).isEqualTo(modelB);
        // The grant of a direct selection belongs to the actor who made it, also in the Session of another owner.
        assertThat(wake(session, "loop:later").modelSelection())
                .isEqualTo(Map.of("modelId", "model-a", "revision", 2L, "hostCatalog", true));
    }

    @Test
    void aWakeTurnMayUseWhatTheCatalogAllowsTheOwner() {
        publish(null, new CatalogEntry("shared", "Shared", 8_192L, null, null),
                new CatalogEntry("bobs", "Bob's", null, null, List.of("bob")));
        String session = create("alice", "create", "shared", null, null, null).sessionId();
        assertThat(wake(session, "loop:1").modelSelection()).containsEntry("modelId", "shared");
        pick("bob", session, "bobs", "bobs", null, 1);
        assertThat(wake(session, "loop:2")).isEqualTo(new TurnSettings(null, null, null, null, true));

        // A refusal ends the Turn, so it is not recorded; what a Turn got before stays.
        publish(1L, new CatalogEntry("bobs", "Bob's", 16_384L, null, List.of("alice", "bob")));
        assertThat(wake(session, "loop:2").modelSelection()).isEqualTo(
                Map.of("modelId", "bobs", "revision", 2L, "contextWindowSize", 16_384L, "hostCatalog", true));
        publish(2L);
        assertThat(wake(session, "loop:1").modelSelection()).containsEntry("modelId", "shared");
        assertThat(wake(session, "loop:2").modelSelection()).containsEntry("modelId", "bobs");
        assertThat(wake(session, "loop:3").modelUnavailable()).isTrue();

        // The owner counts, also when somebody else created the Session.
        publish(3L, new CatalogEntry("bobs", "Bob's", null, null, List.of("bob")));
        assertThat(wake(session, "loop:4").modelUnavailable()).isTrue();
        jdbc.update("UPDATE ma_session SET owner_actor_key = 'bob' WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        assertThat(wake(session, "loop:4").modelSelection()).containsEntry("modelId", "bobs");
    }

    @Test
    void aChildThatAWakeTurnLaunchedRunsOnTheModelOfThatTurn() throws Exception {
        String session = create("alice", "create", null, null).sessionId();
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        wake(session, "loop:none");
        change("alice", session, "to-b", EFFORT, 0);
        wake(session, "loop:b");
        change("alice", session, "off", new DirectModelSelection("model-b", 1_024L, "none", TIERED), 1);

        String route = "{\"authType\":\"openai\",\"endpointDigest\":\"" + "a".repeat(64)
                + "\",\"providerPin\":\"" + "b".repeat(64) + "\"}";
        var inherited = new TurnModelSelection("model-b", 1, "low", 32_768L, List.of("low", "high"), true, TIERED);
        assertThat(child(session, "loop:b", "from-b", "model-b", route)).isEqualTo(inherited);
        assertThat(child(session, "loop:none", "from-none", "model-b", route)).isEqualTo(
                new TurnModelSelection("model-b", 1, null, null, null, false, null));
        // The Harness never asked for this Turn's model, as before this query existed.
        assertThat(child(session, "loop:old", "from-old", "model-b", route)).isEqualTo(
                new TurnModelSelection("model-b", 1, "none", 1_024L, List.of("low", "high"), true, TIERED));

        // The child keeps the model of its launch, which no catalog lists.
        String child = jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id=? AND parent_session_id=?"
                + " AND reasoning_effort='low'", String.class, tenant, session);
        assertThat(wake(child, "loop:child").modelSelection()).containsEntry("modelId", "model-b")
                .containsEntry("reasoningEffort", "low");
    }

    @Test
    void aTurnThatRacesWithAChangeSeesTheWholeSelection() throws Exception {
        String session = create("alice", "create", PLAIN, null).sessionId();
        var racer = new AtomicReference<Thread>();
        try (var executor = Executors.newSingleThreadExecutor()) {
            var racing = tx(() -> {
                service.changeSessionModel(tenant, "alice", session, "change", EFFORT, 1);
                var turn = executor.submit(() -> {
                    racer.set(Thread.currentThread());
                    return turn("alice", session, "racing");
                });
                awaitSessionLock(racer);
                return turn;
            });
            assertThat(turnModel(session, racing.get(30, TimeUnit.SECONDS))).isEqualTo(
                    new TurnModelSelection("model-b", 2, "low", 32_768L, List.of("low", "high"), true, TIERED));
        }
    }

    /** Returns once the racing Turn waits for the Session row that the open transaction has locked. */
    private static void awaitSessionLock(AtomicReference<Thread> racer) {
        try {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            while (!locksSession(racer.get())) {
                assertThat(System.nanoTime()).as("The Turn never reached the Session lock").isLessThan(deadline);
                Thread.sleep(5);
            }
            Thread.sleep(200);
            assertThat(locksSession(racer.get())).as("The Turn waits for the Session lock").isTrue();
        } catch (InterruptedException error) {
            throw new IllegalStateException(error);
        }
    }

    private static boolean locksSession(Thread thread) {
        return thread != null && Stream.of(thread.getStackTrace())
                .anyMatch(frame -> frame.getMethodName().equals("requireSessionPolicyForUpdate"));
    }

    private TurnModelSelection child(String session, String prompt, String key, String model, String route)
            throws Exception {
        var snapshot = json.readTree("{\"version\":1,\"sourcePromptId\":\"" + prompt + "\",\"approvalMode\":\"default\","
                + "\"approvalRevision\":0,\"modelId\":\"" + model + "\",\"modelRevision\":1,\"skillsRef\":null,"
                + "\"modelRoute\":" + route + "}");
        var child = tx(() -> store.insertPublicChildSessionCommand(tenant, session, key, "digest-" + key, "child",
                List.of(Map.of("type", "text", "text", key)), "payload",
                new SessionLineage(session, session, "run-" + key, 1), snapshot));
        assertThat(grantActor(child.sessionId())).isNull();
        return turnModel(child.sessionId(), child.turnId());
    }

    /** What the Harness reads for a Turn it started itself. */
    private TurnSettings wake(String session, String inputId) {
        return settings.bindWake(tenant, session, inputId, true, () -> {});
    }

    private CommandAdmission create(String actor, String key, DirectModelSelection direct, String input) {
        return tx(() -> service.createWorkspaceSession(tenant, actor, key, "qwen-code", null, null, null,
                input == null ? List.of() : text(input), new WorkspaceSelection("ws", "."), null, null, null, null,
                null, null, null, null, null, null, null, null, null, null, null, direct));
    }

    private CommandAdmission create(String actor, String key, String modelId, String effort,
            SessionModelConfig config, DirectModelSelection direct) {
        return tx(() -> service.createWorkspaceSession(tenant, actor, key, "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, modelId, null, null, config, null, null, null,
                effort, null, null, null, null, direct));
    }

    private WebShellModelChangeResult change(String actor,
            String session, String key, DirectModelSelection selection, long revision) {
        return tx(() -> service.changeSessionModel(tenant, actor, session, key, selection, revision));
    }

    private WebShellModelChangeResult pick(String actor, String session, String key, String modelId, String effort,
            long revision) {
        return tx(() -> service.changeWebShellSessionModel(tenant, actor, session, key, modelId, revision, effort));
    }

    private void publish(Long revision, CatalogEntry... entries) {
        catalogs.putCatalog(tenant, revision, List.of(entries));
    }

    private Object compress(String session) {
        var operation = tx(() -> store.beginContextCompression(tenant, session, "alice", "actor-digest",
                UUID.randomUUID().toString(), "digest", 0L, true)).operation();
        return store.contextCompressionRequest(tenant, session, operation.operationId()).get("modelSelection");
    }

    private Object compressChild(String modelId) {
        String child = jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id=? AND model_id=?"
                + " AND parent_session_id IS NOT NULL", String.class, tenant, modelId);
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, child);
        return compress(child);
    }

    private String turn(String actor, String session, String key) {
        List<Map<String, Object>> input = List.of(Map.of("type", "text", "text", key));
        String digest = digests.digest(input);
        return tx(() -> store.insertTurnCommand(tenant, "SUBMIT_TURN", key, digest, session, input, digest, actor))
                .turnId();
    }

    private void complete(String turnId) {
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turnId);
    }

    private TurnModelSelection turnModel(String session, String turnId) {
        return store.findTurnModelSnapshot(tenant, session,
                store.findTurn(tenant, session, turnId).orElseThrow().promptId());
    }

    private String grantActor(String session) {
        return jdbc.queryForObject("SELECT model_grant_actor_key FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, session);
    }

    private JdbcManagedUserMessageStore messages() {
        ManagedAgentService agents = mock(ManagedAgentService.class);
        when(agents.supportsUserMessageQueue()).thenReturn(true);
        when(agents.authorizeUserMessageRead(any(), any(), any())).thenAnswer(call -> store.requireSession(
                call.getArgument(0), call.getArgument(2)));
        when(agents.userMessageInput(anyList())).thenAnswer(call -> service.userMessageInput(call.getArgument(0)));
        return VerificationFixtures.configure(new JdbcManagedUserMessageStore(jdbc, json, digests, agents));
    }

    private Snapshot command(JdbcManagedUserMessageStore messages, String actor, String session, String key,
            Command command) {
        return tx(() -> messages.command(tenant, actor, session, key, command));
    }

    private static Command submit(String text) {
        return new Command("submit", null, null, text(text));
    }

    private static List<InputBlock> text(String text) {
        return List.of(new InputBlock("input_text", text));
    }

    private ManagedAgentStore store() {
        return VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry,
                properties, new SdkHarnessRules());
    }

    private ManagedAgentService service(ManagedAgentStore target) {
        return new ManagedAgentService(target, digests, mock(HarnessCoordinator.class),
                new SdkHarnessBoundary(harness), registry, new SdkHarnessRules());
    }

    private void grant(String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role)"
                + " VALUES (?,?,?,?)", tenant, "ws", actor.getBytes(StandardCharsets.UTF_8), role);
    }

    private <T> T tx(Supplier<T> action) {
        return new TransactionTemplate(manager).execute(status -> action.get());
    }

    private static void assertDeclarationRefused(String profile, List<String> efforts, String defaultEffort,
            Boolean canDisable) {
        assertCode(() -> new ReasoningDeclaration(profile, efforts, defaultEffort, canDisable),
                "invalid_model_selection");
    }

    private static void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
