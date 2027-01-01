package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedModelCatalogController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore.CatalogEntry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "server.address=127.0.0.1",
            "spring.datasource.url=jdbc:h2:mem:dynamic-model-catalog;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.runtime-broker.token=catalog-operator-secret",
            "qwen.managed-agent.model-catalog[0].model-id=static-fallback",
            "qwen.managed-agent.model-catalog[0].label=Static Fallback",
            "qwen.managed-agent.model-catalog[0].context-window-size=65536"
        })
class ManagedDynamicModelCatalogTest {
    private static final String OPERATOR_TOKEN = "catalog-operator-secret";

    @LocalServerPort private int port;
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private ManagedModelCatalogStore catalogStore;

    private final HttpClient http = HttpClient.newHttpClient();
    private String tenant;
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

        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/dynamic-catalog")));
        var fallback = new ManagedAgentProperties.ModelOption();
        fallback.setModelId("static-fallback");
        fallback.setLabel("Static Fallback");
        fallback.setContextWindowSize(65_536L);
        properties.setModelCatalog(List.of(fallback));
        store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry,
                properties, new SdkHarnessRules());

        harness = mock(HarnessConnector.class);
        when(harness.supportsModelSelection()).thenReturn(true);
        when(harness.supportsReasoningEffort()).thenReturn(true);
        when(harness.supportsHostModelCatalog()).thenReturn(true);
        when(harness.supportsModelReasoning()).thenReturn(true);
        when(harness.supportsContextCompression()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                harness, registry, new SdkHarnessRules());
    }

    @Test
    void internalCatalogControllerEnforcesAuthOptimisticConcurrencyAndStaticFallback() throws Exception {
        // Missing or wrong bearer token -> 403.
        assertThat(rawCatalogRequest("GET", "/internal/managed-model-catalog/v1/catalog", tenant, null, null)
                .statusCode()).isEqualTo(403);
        assertThat(rawCatalogRequest("GET", "/internal/managed-model-catalog/v1/catalog", tenant, "wrong", null)
                .statusCode()).isEqualTo(403);

        // Missing tenant header -> 400 invalid_tenant.
        HttpResponse<String> missingTenant = rawCatalogRequest(
                "GET", "/internal/managed-model-catalog/v1/catalog", null, OPERATOR_TOKEN, null);
        assertThat(missingTenant.statusCode()).isEqualTo(400);
        assertThat(json.readTree(missingTenant.body()).at("/error/code").asText()).isEqualTo("invalid_tenant");

        // Initial GET returns static fallback.
        JsonNode initial = catalogJson("GET", "/internal/managed-model-catalog/v1/catalog", null, 200);
        assertThat(initial.path("source").asText()).isEqualTo("static");
        assertThat(initial.path("revision").isNull()).isTrue();
        assertThat(initial.at("/models/0/modelId").asText()).isEqualTo("static-fallback");
        assertThat(initial.at("/models/0/contextWindowSize").asLong()).isEqualTo(65_536L);

        // Initial PUT publishes revision 1; idempotent same-body PUT replays revision 1; different body without expectedRevision conflicts.
        Map<String, Object> v1Body = Map.of("models", List.of(
                Map.of("modelId", "model-a-128k", "label", "Model A", "contextWindowSize", 128_000,
                        "reasoningEfforts", List.of("low", "high")),
                Map.of("modelId", "model-b-32k", "label", "Model B", "contextWindowSize", 32_768,
                        "allowedActorIds", List.of("alice"))));
        JsonNode published = catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", v1Body, 200);
        assertThat(published.path("source").asText()).isEqualTo("dynamic");
        assertThat(published.path("revision").asLong()).isEqualTo(1L);
        assertThat(catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", v1Body, 200)
                .path("revision").asLong()).isEqualTo(1L);
        assertThat(catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog",
                Map.of("models", List.of()), 409).at("/error/code").asText())
                .isEqualTo("model_catalog_conflict");

        // Advance revision 1 -> 2, reject stale expectedRevision=1 on PUT/DELETE, publish empty models:[] (rev 3) withdrawing all models, then DELETE back to static.
        JsonNode v2 = catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", Map.of(
                "expectedRevision", 1,
                "models", List.of(Map.of("modelId", "model-c-200k", "label", "Model C", "contextWindowSize", 200_000))),
                200);
        assertThat(v2.path("revision").asLong()).isEqualTo(2L);
        assertThat(catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", Map.of(
                "expectedRevision", 1,
                "models", List.of(Map.of("modelId", "model-stale", "label", "Stale"))), 409)
                .at("/error/code").asText()).isEqualTo("model_catalog_conflict");
        assertThat(catalogJson("GET", "/internal/managed-model-catalog/v1/catalog", null, 200)
                .path("revision").asLong()).isEqualTo(2L);
        assertThat(catalogJson("DELETE", "/internal/managed-model-catalog/v1/catalog?expectedRevision=1", null, 409)
                .at("/error/code").asText()).isEqualTo("model_catalog_conflict");
        JsonNode withdrawn = catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", Map.of(
                "expectedRevision", 2,
                "models", List.of()), 200);
        assertThat(withdrawn.path("source").asText()).isEqualTo("dynamic");
        assertThat(withdrawn.path("revision").asLong()).isEqualTo(3L);
        assertThat(withdrawn.path("models")).isEmpty();
        assertThat(service.queryWebShellSessionOptions(tenant, "alice", "qwen-code").models()).isEmpty();
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "alice-empty-dynamic", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "static-fallback")),
                "unsupported_model");
        JsonNode reset = catalogJson("DELETE", "/internal/managed-model-catalog/v1/catalog?expectedRevision=3",
                null, 200);
        assertThat(reset.path("source").asText()).isEqualTo("static");
        assertThat(reset.at("/models/0/modelId").asText()).isEqualTo("static-fallback");
    }

    @Test
    void actorFilteringAdmissionRefreshAndRevocationKeepAdmittedTurnsFrozenAndGateNewWork() {
        catalogStore.putCatalog(tenant, null, List.of(
                new CatalogEntry("model-a-128k", "Model A", 128_000L, List.of("low", "high"), null),
                new CatalogEntry("model-alice-32k", "Alice 32K", 32_768L, List.of("low", "medium"),
                        List.of("alice"))));

        // Alice sees both models in session-options/query; Bob sees only model-a-128k.
        assertThat(service.queryWebShellSessionOptions(tenant, "alice", "qwen-code").models())
                .containsExactly(
                        new WebShellModelOption("model-a-128k", "Model A", List.of("low", "high"), 128_000L),
                        new WebShellModelOption("model-alice-32k", "Alice 32K", List.of("low", "medium"), 32_768L));
        assertThat(service.queryWebShellSessionOptions(tenant, "bob", "qwen-code").models())
                .containsExactly(
                        new WebShellModelOption("model-a-128k", "Model A", List.of("low", "high"), 128_000L));

        // Bob cannot create or switch to Alice-only model.
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(
                tenant, "bob", "bob-create-denied", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "model-alice-32k")),
                "unsupported_model");

        // Older Harness lacking host-model-catalog/1 hides dynamic options and refuses dynamic catalog selection.
        when(harness.supportsHostModelCatalog()).thenReturn(false);
        var oldOptions = service.queryWebShellSessionOptions(tenant, "alice", "qwen-code");
        assertThat(oldOptions.modelSelectionSupported()).isFalse();
        assertThat(oldOptions.models()).isEmpty();
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "alice-old-harness", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "model-alice-32k")),
                "unsupported_feature");
        when(harness.supportsHostModelCatalog()).thenReturn(true);

        // Alice creates Session with initial Turn on model-alice-32k (medium).
        var firstInput = List.of(new InputBlock("input_text", "turn-1"));
        var created = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "alice-create", "qwen-code", null, null, null, firstInput,
                new WorkspaceSelection("ws", "."), null, null, null, "model-alice-32k",
                null, null, null, null, null, null, "medium"));
        String sessionId = created.sessionId();
        var turn1 = store.findTurn(tenant, sessionId, created.turnId()).orElseThrow();
        var expectedInitial = new TurnModelSelection("model-alice-32k", 1, "medium", 32_768L,
                List.of("low", "medium"), true);
        assertThat(store.findTurnModelSnapshot(tenant, sessionId, turn1.promptId())).isEqualTo(expectedInitial);
        assertThat(store.findSessionModelSnapshot(tenant, sessionId)).isEqualTo(expectedInitial);
        when(harness.supportsHostModelCatalog()).thenReturn(false);
        assertThat(service.queryWebShellSessionModels(tenant, "alice", sessionId).supported()).isFalse();
        when(harness.supportsHostModelCatalog()).thenReturn(true);

        // Bob cannot run a Turn on the Session while Alice-only model is selected.
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, sessionId, created.turnId());
        assertCode(() -> transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "bob-turn-denied", "sha256:" + "1".repeat(64), sessionId,
                List.of(Map.of("type", "text", "text", "bob")), "sha256:" + "1".repeat(64), "bob")),
                "model_unavailable");

        // Host updates model-alice-32k's window in place (32,768 -> 49,152): Turn 1 stays frozen at 32,768, Turn 2 gets 49,152.
        catalogStore.putCatalog(tenant, 1L, List.of(
                new CatalogEntry("model-a-128k", "Model A", 128_000L, List.of("low", "high"), null),
                new CatalogEntry("model-alice-32k", "Alice 48K", 49_152L, List.of("low", "medium"),
                        List.of("alice"))));
        var turn2Admitted = transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "alice-turn-2", "sha256:" + "2".repeat(64), sessionId,
                List.of(Map.of("type", "text", "text", "turn-2")), "sha256:" + "2".repeat(64), "alice"));
        var turn2 = store.findTurn(tenant, sessionId, turn2Admitted.turnId()).orElseThrow();
        assertThat(store.findTurnModelSnapshot(tenant, sessionId, turn1.promptId()).contextWindowSize())
                .isEqualTo(32_768L);
        assertThat(store.findTurnModelSnapshot(tenant, sessionId, turn2.promptId()).contextWindowSize())
                .isEqualTo(49_152L);

        // Host removes model-alice-32k from catalog: Turn 2 remains frozen, but Turn 3 and compression fail with 409 model_unavailable.
        catalogStore.putCatalog(tenant, 2L, List.of(
                new CatalogEntry("model-a-128k", "Model A", 128_000L, List.of("low", "high"), null)));
        assertThat(store.findTurnModelSnapshot(tenant, sessionId, turn2.promptId()).modelId())
                .isEqualTo("model-alice-32k");
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, sessionId, turn2Admitted.turnId());
        assertCode(() -> transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "alice-turn-3", "sha256:" + "3".repeat(64), sessionId,
                List.of(Map.of("type", "text", "text", "turn-3")), "sha256:" + "3".repeat(64), "alice")),
                "model_unavailable");
        assertCode(() -> transaction().execute(status -> store.beginContextCompression(
                tenant, sessionId, "alice", "actor-digest", "compress-revoked", "req-digest", 0L, true)),
                "model_unavailable");

        // Switching to a currently published model unblocks subsequent Turns and context compression.
        assertThat(transaction().execute(status -> service.changeWebShellSessionModel(
                tenant, "alice", sessionId, "switch-to-a", "model-a-128k", 1L, "high"))
                .modelSelection()).isEqualTo(new WebShellModelSelection("model-a-128k", 2L, "high"));
        assertThat(store.findSessionModelSnapshot(tenant, sessionId))
                .isEqualTo(new TurnModelSelection("model-a-128k", 2, "high", 128_000L,
                        List.of("low", "high"), true));

        // Republishing without the selected reasoning effort ("high") blocks new Turns and compression with 409 model_unavailable.
        catalogStore.putCatalog(tenant, 3L, List.of(
                new CatalogEntry("model-a-128k", "Model A", 128_000L, List.of("low"), null)));
        assertCode(() -> transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "alice-effort-removed", "sha256:" + "4".repeat(64), sessionId,
                List.of(Map.of("type", "text", "text", "effort-removed")), "sha256:" + "4".repeat(64), "alice")),
                "model_unavailable");
        assertCode(() -> transaction().execute(status -> store.beginContextCompression(
                tenant, sessionId, "alice", "actor-digest", "compress-effort-removed", "req-digest", 0L, true)),
                "model_unavailable");

        // Restore "high" effort and verify compression request carries full host-catalog snapshot.
        catalogStore.putCatalog(tenant, 4L, List.of(
                new CatalogEntry("model-a-128k", "Model A", 128_000L, List.of("low", "high"), null),
                new CatalogEntry("static-fallback", "Dynamic Static", 32_768L, null, null)));
        var compressed = transaction().execute(status -> store.beginContextCompression(
                tenant, sessionId, "alice", "actor-digest", "compress-ok", "req-digest", 0L, true));
        assertThat(store.contextCompressionRequest(tenant, sessionId, compressed.operation().operationId()))
                .containsEntry("modelSelection", Map.of(
                        "modelId", "model-a-128k",
                        "revision", 2,
                        "reasoningEffort", "high",
                        "contextWindowSize", 128_000,
                        "reasoningEfforts", List.of("low", "high"),
                        "hostCatalog", true));

        // Deleting dynamic catalog flips a static-counterpart session back to hostCatalog=false & static window,
        // while a dynamic-only selection fails closed with 409 model_unavailable.
        var staticCounterpart = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "alice-static-counterpart", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "static-fallback"));
        var dynamicOnly = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "alice-dynamic-only", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "model-a-128k"));
        assertThat(store.findSessionModelSnapshot(tenant, staticCounterpart.sessionId()).hostCatalog()).isTrue();
        catalogStore.deleteCatalog(tenant, null);
        var postResetTurn = transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "alice-post-reset", "sha256:" + "5".repeat(64), staticCounterpart.sessionId(),
                List.of(Map.of("type", "text", "text", "post-reset")), "sha256:" + "5".repeat(64), "alice"));
        var postResetSnapshot = store.findTurnModelSnapshot(tenant, staticCounterpart.sessionId(),
                store.findTurn(tenant, staticCounterpart.sessionId(), postResetTurn.turnId()).orElseThrow().promptId());
        assertThat(postResetSnapshot).isEqualTo(new TurnModelSelection(
                "static-fallback", 1, null, 65_536L, null, false));
        assertThat(store.findSessionModelSnapshot(tenant, staticCounterpart.sessionId()).hostCatalog()).isFalse();
        assertCode(() -> transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", "alice-dynamic-only-after-delete", "sha256:" + "6".repeat(64),
                dynamicOnly.sessionId(), List.of(Map.of("type", "text", "text", "after-delete")),
                "sha256:" + "6".repeat(64), "alice")),
                "model_unavailable");
        assertCode(() -> transaction().execute(status -> store.beginContextCompression(
                tenant, dynamicOnly.sessionId(), "alice", "actor-digest", "compress-after-delete",
                "req-digest", 0L, true)),
                "model_unavailable");
    }

    @Test
    void validatesCatalogPayloadBoundsIsolatesTenantsAndSessionsAndEnforcesLoopbackInternalListener() throws Exception {
        // Negative validation cases -> 400 invalid_model_catalog and 413 model_catalog_too_large.
        for (Map<String, Object> badBody : List.of(
                Map.<String, Object>of("models", List.of(
                        Map.of("modelId", "dup", "label", "A"),
                        Map.of("modelId", "dup", "label", "B"))),
                Map.<String, Object>of("models", List.of(
                        Map.of("modelId", "bad-win", "contextWindowSize", 0))),
                Map.<String, Object>of("models", List.of(
                        Map.of("modelId", "bad-effort", "reasoningEfforts", List.of("low", "low")))),
                Map.<String, Object>of("models", List.of(
                        Map.of("modelId", "bad-actor", "allowedActorIds", List.of("alice", "alice")))),
                Map.<String, Object>of("models", List.of(
                        Map.of("modelId", "bad\nid", "label", "Ctrl"))),
                Map.<String, Object>of("models", List.of(), "unknownField", true))) {
            assertThat(catalogJson("PUT", "/internal/managed-model-catalog/v1/catalog", badBody, 400)
                    .at("/error/code").asText()).isEqualTo("invalid_model_catalog");
        }
        String oversized = "{\"models\":[{\"modelId\":\"big\",\"label\":\"" + "a".repeat(260 * 1024) + "\"}]}";
        HttpResponse<String> tooLarge = http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/internal/managed-model-catalog/v1/catalog"))
                        .header("X-Qwen-Tenant-Id", tenant)
                        .header("Authorization", "Bearer " + OPERATOR_TOKEN)
                        .header("Content-Type", "application/json")
                        .PUT(HttpRequest.BodyPublishers.ofString(oversized))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(tooLarge.statusCode()).isEqualTo(413);
        assertThat(json.readTree(tooLarge.body()).at("/error/code").asText()).isEqualTo("model_catalog_too_large");

        // Internal-server port enforces loopback via OperatorCredential.require (R1-17).
        var internalProps = new ManagedAgentProperties();
        internalProps.getRuntimeBroker().setToken(OPERATOR_TOKEN);
        internalProps.getInternalServer().setPort(18081);
        internalProps.getInternalServer().setAddress("127.0.0.1");
        var controller = new ManagedModelCatalogController(catalogStore, internalProps, new ServerProperties());
        var remoteReq = mock(HttpServletRequest.class);
        when(remoteReq.getLocalPort()).thenReturn(18081);
        when(remoteReq.getLocalAddr()).thenReturn("127.0.0.1");
        when(remoteReq.getRemoteAddr()).thenReturn("10.0.0.5");
        when(remoteReq.getHeader("Authorization")).thenReturn("Bearer " + OPERATOR_TOKEN);
        when(remoteReq.getHeader("X-Qwen-Tenant-Id")).thenReturn(tenant);
        assertThatThrownBy(() -> controller.getCatalog(remoteReq))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("operator_credential_required");
                });

        // Multi-tenant isolation & multi-Session isolation (R1-24).
        String tenantB = UUID.randomUUID().toString();
        catalogStore.putCatalog(tenant, null, List.of(
                new CatalogEntry("tenant-a-128k", "A 128K", 128_000L, List.of("low", "high"), null),
                new CatalogEntry("tenant-a-32k", "A 32K", 32_768L, null, null)));
        assertThat(catalogStore.getCatalog(tenantB).source()).isEqualTo("static");
        assertThat(service.queryWebShellSessionOptions(tenantB, "alice", "qwen-code").models())
                .extracting(WebShellModelOption::modelId)
                .containsExactly("static-fallback");

        var s1 = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "iso-s1", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "tenant-a-128k"));
        var s2 = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "alice", "iso-s2", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "s2-turn")),
                new WorkspaceSelection("ws", "."), null, null, null, "tenant-a-128k", null,
                null, null, null, null, null, "high"));
        var s2Turn = store.findTurn(tenant, s2.sessionId(), s2.turnId()).orElseThrow();
        transaction().execute(status -> service.changeWebShellSessionModel(
                tenant, "alice", s1.sessionId(), "iso-s1-switch", "tenant-a-32k", 1L, null));
        assertThat(store.findSessionModelSnapshot(tenant, s1.sessionId()).modelId()).isEqualTo("tenant-a-32k");
        assertThat(store.findSessionModelSnapshot(tenant, s2.sessionId()).modelId()).isEqualTo("tenant-a-128k");
        assertThat(store.findTurnModelSnapshot(tenant, s2.sessionId(), s2Turn.promptId()).contextWindowSize())
                .isEqualTo(128_000L);

        // Depth-1 public child inherits frozen host-catalog window/flag from source ma_turn even after live parent model switch (R1-8, R2-1).
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, s2.sessionId());
        transaction().execute(status -> service.changeWebShellSessionModel(
                tenant, "alice", s2.sessionId(), "s2-live-switch", "tenant-a-32k", 1L, null));
        assertThat(store.findSessionModelSnapshot(tenant, s2.sessionId()).modelId()).isEqualTo("tenant-a-32k");
        String routeJson = """
                {"authType":"openai",
                 "endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                 "providerPin":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}""";
        var hostChildSnapshot = json.readTree(
                "{\"version\":1,\"sourcePromptId\":\"" + s2Turn.promptId() + "\",\"approvalMode\":\"default\","
                        + "\"approvalRevision\":0,\"modelId\":\"tenant-a-128k\",\"modelRevision\":1,"
                        + "\"skillsRef\":null,\"modelRoute\":" + routeJson + "}");
        var childAdmitted = transaction().execute(status -> store.insertPublicChildSessionCommand(
                tenant, s2.sessionId(), "child-host-cat", "child-host-cat-digest", "child",
                List.of(Map.of("type", "text", "text", "hello child")), "child-payload",
                new SessionLineage(s2.sessionId(), s2.sessionId(), "run-child-1", 1), hostChildSnapshot));
        var childTurn = store.findTurn(tenant, childAdmitted.sessionId(), childAdmitted.turnId()).orElseThrow();
        var childModel = store.findTurnModelSnapshot(tenant, childAdmitted.sessionId(), childTurn.promptId());
        assertThat(childModel.modelId()).isEqualTo("tenant-a-128k");
        assertThat(childModel.contextWindowSize()).isEqualTo(128_000L);
        assertThat(childModel.hostCatalog()).isTrue();
        assertThat(childModel.reasoningEffort()).isEqualTo("high");
        assertThat(store.findSessionModelSnapshot(tenant, childAdmitted.sessionId()).reasoningEffort())
                .isEqualTo("high");

        // Origin-routed or mismatched-model depth-1 children do not inherit host-catalog columns (R2-11).
        // The effort follows the origin model, not the child's own model.
        String hexC = "c".repeat(64);
        String hexD = "d".repeat(64);
        for (String originModelId : List.of("tenant-a-128k", "other-origin")) {
            var originChildSnapshot = json.readTree(
                    "{\"version\":1,\"sourcePromptId\":\"" + s2Turn.promptId() + "\",\"approvalMode\":\"default\","
                            + "\"approvalRevision\":0,\"modelId\":\"tenant-a-32k\",\"modelRevision\":1,"
                            + "\"skillsRef\":null,\"modelRoute\":{\"authType\":\"openai\","
                            + "\"endpointDigest\":\"" + "a".repeat(64) + "\",\"providerPin\":\"" + "b".repeat(64) + "\","
                            + "\"origin\":{\"modelId\":\"" + originModelId + "\",\"authType\":\"openai\","
                            + "\"endpointDigest\":\"" + hexC + "\",\"providerPin\":\"" + hexD + "\"}}}");
            var originChild = transaction().execute(status -> store.insertPublicChildSessionCommand(
                    tenant, s2.sessionId(), "child-" + originModelId, "digest-" + originModelId, "child",
                    List.of(Map.of("type", "text", "text", "origin")), "origin-payload",
                    new SessionLineage(s2.sessionId(), s2.sessionId(), "run-" + originModelId, 1),
                    originChildSnapshot));
            var originModel = store.findTurnModelSnapshot(tenant, originChild.sessionId(),
                    store.findTurn(tenant, originChild.sessionId(), originChild.turnId()).orElseThrow().promptId());
            assertThat(originModel.contextWindowSize()).isNull();
            assertThat(originModel.hostCatalog()).isFalse();
            assertThat(originModel.reasoningEffort())
                    .isEqualTo("tenant-a-128k".equals(originModelId) ? "high" : null);
        }

        var mismatchChildSnapshot = json.readTree(
                "{\"version\":1,\"sourcePromptId\":\"" + s2Turn.promptId() + "\",\"approvalMode\":\"default\","
                        + "\"approvalRevision\":0,\"modelId\":\"tenant-a-32k\",\"modelRevision\":2,"
                        + "\"skillsRef\":null,\"modelRoute\":" + routeJson + "}");
        var mismatchChild = transaction().execute(status -> store.insertPublicChildSessionCommand(
                tenant, s2.sessionId(), "child-mismatch", "child-mismatch-digest", "child",
                List.of(Map.of("type", "text", "text", "mismatch")), "mismatch-payload",
                new SessionLineage(s2.sessionId(), s2.sessionId(), "run-child-3", 1), mismatchChildSnapshot));
        var mismatchModel = store.findTurnModelSnapshot(tenant, mismatchChild.sessionId(),
                store.findTurn(tenant, mismatchChild.sessionId(), mismatchChild.turnId()).orElseThrow().promptId());
        assertThat(mismatchModel.contextWindowSize()).isNull();
        assertThat(mismatchModel.hostCatalog()).isFalse();
        assertThat(mismatchModel.reasoningEffort()).isNull();
    }

    @Test
    void publishesReasoningDeclarationsAndRefusesEveryOtherForm() throws Exception {
        String path = "/internal/managed-model-catalog/v1/catalog";
        JsonNode declared = json.readTree("""
                {"models":[
                 {"modelId":"tiered","label":"Tiered","reasoning":{"profile":"openai-effort",
                  "efforts":["low","high"],"defaultEffort":"high"}},
                 {"modelId":"always","label":"Always","reasoning":{"profile":"qwen-chat-template","canDisable":false}}]}""");
        JsonNode published = catalogJson("PUT", path, declared, 200);
        assertThat(published.at("/models/0/reasoning")).isEqualTo(declared.at("/models/0/reasoning"));
        assertThat(published.at("/models/0/reasoningEfforts")).isEqualTo(declared.at("/models/0/reasoning/efforts"));
        assertThat(published.at("/models/1")).isEqualTo(declared.at("/models/1"));
        assertThat(catalogJson("PUT", path, declared, 200).path("revision").asLong()).isEqualTo(1L);
        // A host can send back what it read.
        JsonNode read = catalogJson("GET", path, null, 200);
        assertThat(read.path("models")).isEqualTo(published.path("models"));
        assertThat(catalogJson("PUT", path, Map.of("expectedRevision", 1, "models", read.path("models")), 200)
                .path("models")).isEqualTo(published.path("models"));

        String tiers = "\"efforts\":[\"low\"],\"defaultEffort\":\"low\"";
        for (String entry : List.of(
                "\"reasoning\":true",
                "\"reasoning\":{" + tiers + "}",
                "\"reasoning\":{\"profile\":\"gemini-thinking\"}",
                "\"reasoning\":{\"profile\":\"openai-effort\"}",
                "\"reasoning\":{\"profile\":\"openai-effort\",\"efforts\":[\"low\"],\"defaultEffort\":\"high\"}",
                "\"reasoning\":{\"profile\":\"openai-effort\",\"efforts\":[\"none\"],\"defaultEffort\":\"none\"}",
                "\"reasoning\":{\"profile\":\"dashscope-thinking\"," + tiers + "}",
                "\"reasoning\":{\"profile\":\"dashscope-thinking\",\"canDisable\":true}",
                "\"reasoning\":{\"profile\":\"dashscope-thinking\",\"toggleOnly\":true}",
                "\"reasoning\":{\"profile\":\"dashscope-thinking\",\"thinking\":true}",
                "\"reasoning\":{\"profile\":\"dashscope-thinking\",\"disableField\":\"enable_thinking\"}",
                "\"reasoningEfforts\":[\"none\",\"low\"]",
                "\"reasoningEfforts\":[\"low\"],\"reasoning\":{\"profile\":\"dashscope-thinking\"}",
                "\"reasoningEfforts\":[\"high\"],\"reasoning\":{\"profile\":\"openai-effort\"," + tiers + "}")) {
            JsonNode body = json.readTree("{\"expectedRevision\":2,\"models\":[{\"modelId\":\"bad\"," + entry + "}]}");
            assertThat(catalogJson("PUT", path, body, 400).at("/error/code").asText())
                    .as(entry).isEqualTo("invalid_model_catalog");
        }
        assertThat(catalogJson("GET", path, null, 200).path("revision").asLong()).isEqualTo(2L);
    }

    private JsonNode catalogJson(String method, String path, Object body, int expectedStatus) throws Exception {
        HttpResponse<String> response = rawCatalogRequest(method, path, tenant, OPERATOR_TOKEN, body);
        assertThat(response.statusCode()).as("%s %s -> %s", method, path, response.body()).isEqualTo(expectedStatus);
        return json.readTree(response.body());
    }

    private HttpResponse<String> rawCatalogRequest(
            String method, String path, String tenantHeader, String bearerToken, Object body) throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path));
        if (tenantHeader != null) {
            builder.header("X-Qwen-Tenant-Id", tenantHeader);
        }
        if (bearerToken != null) {
            builder.header("Authorization", "Bearer " + bearerToken);
        }
        if (body != null) {
            builder.header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private void grant(String actor, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?",
                tenant, "ws", actor);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role)"
                + " VALUES (?,?,?,?)", tenant, "ws", actor.getBytes(StandardCharsets.UTF_8), role);
    }

    private TransactionTemplate transaction() {
        return new TransactionTemplate(manager);
    }

    private static void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
