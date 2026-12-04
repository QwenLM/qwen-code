package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedSessionStoreController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSessionModelConfigs;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-model-config;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedSessionModelConfigTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    private final String token = "synthetic-writer-token-0123456789012345";
    private String tenant;
    private ManagedAgentProperties properties;
    private ManagedSessionModelConfigs configs;
    private ManagedAgentStore store;
    private ManagedAgentService service;
    private HarnessConnector harness;
    private DefaultListableBeanFactory beans;

    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,'OWNER')",
                tenant, "actor".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.setModelConfigBaseUrls(List.of("https://models.example/v1"));
        var model = new ManagedAgentProperties.ModelOption();
        model.setModelId("catalog");
        model.setLabel("Catalog model");
        properties.setModelCatalog(List.of(model));
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-config")));
        beans = new DefaultListableBeanFactory();
        beans.registerSingleton("protector", new AesGcmSecretProtector("test-key", new byte[32]));
        configs = repository();
        store = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, properties, new SdkHarnessRules(),
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new RequestDigests(), null),
                null, null, null, null, null, configs);
        harness = mock(HarnessConnector.class);
        when(harness.supportsModelConfiguration()).thenReturn(true);
        when(harness.supportsModelSelection()).thenReturn(true);
        service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), new SdkHarnessBoundary(harness), registry,
                new SdkHarnessRules());
    }

    @Test
    void legacyCreationPersistsConfigurationAndReplaysBeforeAdmissionPolicy() {
        var config = config("legacy-key");
        String session = new TransactionTemplate(manager).execute(status -> service.createSession(
                tenant, "actor", "legacy", "qwen-code", null, null, null, List.of(), config)).sessionId();
        assertThat(store.requireSession(tenant, session).modelConfigDigest()).isEqualTo(config.digest());
        assertThat(configs.read(tenant, session, config.digest()).wireValue()).isEqualTo(config.wireValue());
        properties.setModelConfigBaseUrls(List.of());
        when(harness.supportsModelConfiguration()).thenReturn(false);
        assertThat(new TransactionTemplate(manager).execute(status -> service.createSession(
                tenant, "actor", "legacy", "qwen-code", null, null, null, List.of(), config)).sessionId()).isEqualTo(session);
    }

    @Test
    void freezesEncryptedConfigurationAndReplaysBeforeMutableAdmissionGates() {
        var config = config("synthetic-key-a");
        String session = create("create", config);
        assertThat(store.requireSession(tenant, session).modelConfigDigest()).isEqualTo(config.digest());
        var row = jdbc.queryForMap("SELECT model_config_digest, model_config_key_id, model_config_ciphertext"
                + " FROM ma_session WHERE tenant_id=? AND session_id=?", tenant, session);
        assertThat(row.toString()).doesNotContain("synthetic-key-a", "models.example", "session-model");
        assertThat(repository().read(tenant, session, config.digest()).wireValue()).isEqualTo(config.wireValue());
        when(harness.supportsModelConfiguration()).thenReturn(false);
        properties.setModelConfigBaseUrls(List.of());
        assertThat(create("create", config)).isEqualTo(session);
        assertCode(() -> create("create", config("different-key")), "idempotency_conflict");
        assertCode(() -> create("new", config), "unsupported_feature");
        assertCode(() -> new TransactionTemplate(manager).execute(status ->
                store.changeSessionModel(tenant, "actor", session, "switch", "digest", "catalog", 0, true)),
                "model_config_immutable");
    }

    @Test
    void preservesHistoricalWireJsonAndDigest() throws Exception {
        var config = config("synthetic-key-a");
        assertThat(json.writeValueAsString(config.wireValue())).isEqualTo(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"synthetic-key-a\","
                        + "\"generation_config\":{\"temperature\":0.4}}");
        assertThat(config.digest()).isEqualTo(
                "sha256:3d201abd9923bc43dea7629963073a1c64ff4f4bf60460da13de82cc93df6023");
    }

    @Test
    void preservesAbsentAndEmptyGenerationAndRejectsNulls() {
        assertThat(SessionModelConfig.parse(null)).isNull();
        ObjectNode value = (ObjectNode) json.valueToTree(config("key").wireValue());
        value.remove("generation_config");
        SessionModelConfig absent = SessionModelConfig.parse(value);
        assertThat(absent.wireValue()).doesNotContainKey("generation_config");
        assertThatThrownBy(() -> absent.wireValue().put("model", "changed"))
                .isInstanceOf(UnsupportedOperationException.class);

        value.set("generation_config", json.createObjectNode());
        SessionModelConfig empty = SessionModelConfig.parse(value);
        assertThat(empty.wireValue()).containsEntry("generation_config", Map.of());
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) empty.wireValue()
                .get("generation_config");
        assertThatThrownBy(() -> generation.put("temperature", 1))
                .isInstanceOf(UnsupportedOperationException.class);

        value.putNull("generation_config");
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        value.set("generation_config", json.createObjectNode().putNull("temperature"));
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
    }

    @Test
    void normalizesSamplingNumberTypesBeforeDigesting() throws Exception {
        SessionModelConfig config = SessionModelConfig.parse(json.readTree(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"key\","
                        + "\"generation_config\":{\"top_k\":1e0,\"max_tokens\":1.0,"
                        + "\"max_completion_tokens\":1.0,\"max_new_tokens\":1e0,"
                        + "\"seed\":1,\"temperature\":1}}"));
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) config.wireValue()
                .get("generation_config");
        for (String field : List.of("top_k", "max_tokens", "max_completion_tokens", "max_new_tokens", "seed")) {
            assertThat(generation.get(field)).isInstanceOf(Integer.class).isEqualTo(1);
        }
        assertThat(generation.get("temperature")).isInstanceOf(Double.class).isEqualTo(1.0);
        assertThat(config.digest()).isEqualTo(SessionModelConfig.parse(
                json.valueToTree(config.wireValue())).digest());
    }

    @Test
    void keepsTheOutputBudgetUnderTheKeyTheCallerChose() throws Exception {
        // A GPT-5 / o-series connection needs `max_completion_tokens` on the wire;
        // the server must neither reject it nor fold it into `max_tokens`.
        Map<String, SessionModelConfig> byKey = new java.util.LinkedHashMap<>();
        for (String key : List.of("max_tokens", "max_completion_tokens", "max_new_tokens")) {
            byKey.put(key, SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai",
                    "model", "gpt-5.5", "base_url", "https://models.example/v1", "api_key", "key",
                    "generation_config", Map.of(key, 4096)))));
        }
        byKey.forEach((key, config) -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> generation = (Map<String, Object>) config.wireValue().get("generation_config");
            assertThat(generation).containsOnly(Map.entry(key, 4096));
        });
        assertThat(byKey.values().stream().map(SessionModelConfig::digest).distinct()).hasSize(3);
        assertThat(json.writeValueAsString(byKey.get("max_completion_tokens").wireValue()))
                .contains("\"generation_config\":{\"max_completion_tokens\":4096}");
    }

    @Test
    void requiresAdmissionPolicyAndDoesNotLeavePartialSessions() {
        properties.setModelConfigBaseUrls(List.of());
        assertCode(() -> create("denied", config("key")), "model_endpoint_not_allowed");
        properties.setModelConfigBaseUrls(List.of("https://models.example/v1"));
        beans.destroySingleton("protector");
        assertCode(() -> create("missing-key", config("key")), "model_config_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant)).isZero();
    }

    @Test
    void checksWorkspaceAccessBeforeEndpointPolicy() {
        properties.setModelConfigBaseUrls(List.of());
        assertCode(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                tenant, "stranger", "unauthorized", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, config("key"))),
                "workspace_not_found");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant)).isZero();
    }

    @Test
    void configuredSessionsDoNotAdvertiseCatalogSwitching() {
        String configured = create("configured", config("key"));
        assertThat(service.getWebShellSession(tenant, "actor", configured).capabilities().modelChange()).isFalse();
        assertThat(service.queryWebShellSessionModels(tenant, "actor", configured).supported()).isFalse();
        String ordinary = create("ordinary", null);
        assertThat(service.getWebShellSession(tenant, "actor", ordinary).capabilities().modelChange()).isTrue();
        assertThat(service.queryWebShellSessionModels(tenant, "actor", ordinary).supported()).isTrue();
    }

    @Test
    void refusesCatalogSelectionTogetherWithACompleteConfigurationAtBothAdmissionLayers() {
        var config = config("key");
        assertCode(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                tenant, "actor", "service-pair", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "catalog", null, null, config)),
                "invalid_model_config");
        var command = SessionCreationCommand.builder().tenantId(tenant).actorId("actor")
                .idempotencyKey("store-pair").requestDigest("pair-digest").agentId("qwen-code")
                .selection(new WorkspaceSelection("ws", ".")).modelId("catalog").modelConfig(config).build();
        assertCode(() -> new TransactionTemplate(manager).execute(status -> store.insertWorkspaceSessionCommand(command)),
                "invalid_model_config");
        assertThat(store.requireSession(tenant, create("config-only", config)).modelConfigDigest()).isEqualTo(config.digest());
    }

    @Test
    void reencryptsInheritedConfigurationForTheChildIdentity() {
        var config = config("parent-key");
        String parent = create("parent", config);
        var input = List.<Map<String, Object>>of(Map.of("type", "workflow_launch"));
        String child = new TransactionTemplate(manager).execute(status -> store.insertChildSessionCommand(
                tenant, parent, "child", "child-digest", "Child", input,
                com.alibaba.qwen.code.daemon.SubmitHarnessTurn.computePayloadDigest(input),
                new SessionLineage(parent, parent, "workflow-run", 1))).sessionId();
        assertThat(configs.read(tenant, child, config.digest()).wireValue()).isEqualTo(config.wireValue());
        String parentCiphertext = jdbc.queryForObject("SELECT model_config_ciphertext FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, parent);
        assertThat(jdbc.queryForObject("SELECT model_config_ciphertext FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, child)).isNotEqualTo(parentCiphertext);
        jdbc.update("UPDATE ma_session SET model_config_ciphertext=? WHERE tenant_id=? AND session_id=?", parentCiphertext, tenant, child);
        assertCode(() -> configs.read(tenant, child, config.digest()), "model_config_unavailable");
    }

    @Test
    void missingEncryptionKeyIsAConfigurationRefusal() {
        var config = config("key");
        String session = create("key-rotation", config);
        beans.destroySingleton("protector");
        beans.registerSingleton("protector", new AesGcmSecretProtector("replacement-key", new byte[32]));
        assertCode(() -> configs.read(tenant, session, config.digest()), "model_config_unavailable");
    }

    @Test
    void privateReadValidatesWriterBeforeAuthorization() throws Exception {
        var authority = mock(JdbcManagedSessionStore.class);
        var modelConfigs = mock(ManagedSessionModelConfigs.class);
        var config = config("key");
        when(modelConfigs.read(tenant, "session", config.digest())).thenReturn(config);
        var controller = new ManagedSessionStoreController(authority, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", modelConfigs);
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .addFilters(new TenantContextFilter(json))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        var body = json.createObjectNode().put("workspaceId", "ws").put("writerGeneration", 1)
                .put("expectedDigest", config.digest());
        mvc.perform(post("/internal/managed-session-store/v1/sessions/session/model-config:query")
                .header(TenantContextFilter.HEADER, tenant)
                .header(com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(authority, modelConfigs);
        body.put("writerId", "writer");
        var response = mvc.perform(post("/internal/managed-session-store/v1/sessions/session/model-config:query")
                .header(TenantContextFilter.HEADER, tenant)
                .header(com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)))
                .andExpect(status().isOk()).andReturn().getResponse();
        assertThat(response.getHeaders(HttpHeaders.CACHE_CONTROL)).containsExactly("no-store");
    }

    @Test
    void privateReadRequiresCurrentTenantWorkspaceWriterGenerationAndDigest() {
        var config = config("private-key");
        String session = create("private", config);
        var sessionStore = VerificationFixtures.managedSessionStore(jdbc);
        new TransactionTemplate(manager).execute(status -> sessionStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var controller = new ManagedSessionStoreController(sessionStore, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", configs);
        var request = new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), null);
        var response = new MockHttpServletResponse();
        var result = new TransactionTemplate(manager).execute(status -> controller.modelConfig(new TenantContext(tenant, null), session,
                token, request, new HttpHeaders(), response));
        assertThat(response.getHeaders(HttpHeaders.CACHE_CONTROL)).containsExactly("no-store");
        assertThat(result.getBody()).isEqualTo(Map.of("digest", config.digest(), "config", config.wireValue()));
        for (var invalid : List.of(
                new ManagedSessionStoreController.ModelConfigQuery("other", "writer", 1, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "other", 1, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 2, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "unknown"),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, "sha256:" + "0".repeat(64), null))) {
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                    new TenantContext(tenant, null), session, token, invalid, new HttpHeaders(),
                    new MockHttpServletResponse()))).isInstanceOf(ManagedAgentException.class);
        }
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                new TenantContext("other", null), session, token, request, new HttpHeaders(),
                new MockHttpServletResponse()))).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                new TenantContext(tenant, null), session, "wrong-token", request, new HttpHeaders(),
                new MockHttpServletResponse()))).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void secretReadsPreserveLegacyCloseAndLifecycleAuthority() {
        var config = config("hook-key");
        String session = create("hooks", config);
        var authority = mock(JdbcManagedSessionStore.class);
        var controller = new ManagedSessionStoreController(authority, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", configs);
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "legacy-close"),
                new HttpHeaders(), new MockHttpServletResponse());
        verify(authority).authorizeOrdinary(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, "legacy-close"));
        var headers = new HttpHeaders();
        var lifecycle = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority(UUID.randomUUID().toString(), 1);
        headers.set(com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority.OPERATION_HEADER, lifecycle.operationId());
        headers.set(com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority.GENERATION_HEADER, "1");
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), null),
                headers, new MockHttpServletResponse());
        verify(authority).authorizeLifecycle(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, null), lifecycle);
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "legacy-close"),
                headers, new MockHttpServletResponse());
        verify(authority, org.mockito.Mockito.times(2)).authorizeLifecycle(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, null), lifecycle);
    }

    @Test
    void validatesConnectionAndGenerationFieldsWithoutLeakingSecrets() {
        for (var override : List.of(Map.of("protocol", "qwen-oauth"), Map.of("base_url", "file:///tmp/model"),
                Map.of("base_url", "https://user:password@models.example/v1"), Map.of("api_key", "bad\nkey"),
                Map.of("generation_config", Map.of("temperature", 3)), Map.of("generation_config", Map.of("max_tokens", 0.5)),
                Map.of("generation_config", Map.of("max_completion_tokens", 0)),
                Map.of("generation_config", Map.of("max_new_tokens", 2.5)),
                Map.of("generation_config", Map.of("max_output_tokens", 1024)),
                Map.of("unknown", "private-secret"))) {
            var value = json.valueToTree(config("private-secret").wireValue()).deepCopy();
            ((com.fasterxml.jackson.databind.node.ObjectNode) value).setAll((com.fasterxml.jackson.databind.node.ObjectNode) json.valueToTree(override));
            assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        }
        assertThat(config("private-secret").toString()).doesNotContain("private-secret");
    }

    private ManagedSessionModelConfigs repository() {
        return new ManagedSessionModelConfigs(jdbc, json, beans.getBeanProvider(SecretProtector.class), properties);
    }

    private SessionModelConfig config(String key) {
        return SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai", "model", "session-model",
                "base_url", "https://models.example/v1", "api_key", key, "generation_config", Map.of("temperature", 0.4))));
    }

    private String create(String key, SessionModelConfig config) {
        return new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(tenant, "actor", key,
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), null, null, null,
                null, null, null, config)).sessionId();
    }

    private static void assertCode(Runnable work, String code) {
        assertThatThrownBy(work::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
