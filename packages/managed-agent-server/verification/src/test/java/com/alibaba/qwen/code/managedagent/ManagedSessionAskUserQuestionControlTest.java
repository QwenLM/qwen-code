package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.RETURNS_DEFAULTS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.withSettings;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:ask-user-question-control;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false"
})
@AutoConfigureMockMvc
@Import(ManagedSessionAskUserQuestionControlTest.Config.class)
class ManagedSessionAskUserQuestionControlTest {
    @Autowired private MockMvc mvc;
    @Autowired private ObjectMapper json;
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private HarnessConnector mockHarness;

    private static final AtomicBoolean SUPPORTS_ASK_USER_QUESTION_CONTROL = new AtomicBoolean(true);

    private String tenant;

    @TestConfiguration
    static class Config {
        @Bean
        @Primary
        HarnessConnector testHarness() {
            // Scheduled coordinators poll the harness concurrently, so configure
            // answers at mock creation instead of mutating Mockito stubbing.
            return mock(HarnessConnector.class, withSettings().stubOnly().defaultAnswer(call -> switch (call.getMethod().getName()) {
                case "isAvailable", "isWorkspaceFilesAvailable" -> true;
                case "supportsAskUserQuestionControl" -> SUPPORTS_ASK_USER_QUESTION_CONTROL.get();
                default -> RETURNS_DEFAULTS.answer(call);
            }));
        }
    }

    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        SUPPORTS_ASK_USER_QUESTION_CONTROL.set(true);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                        + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,'OWNER')",
                tenant, "actor".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void publicAndWebShellEndpointsPersistOptOutAndEnforceCapabilityAndIdempotency() throws Exception {
        // Public API: disabled vs omitted
        AuthenticatedTenantActor actor = new AuthenticatedTenantActor() {
            @Override public String tenantId() { return tenant; }
            @Override public String actorId() { return "actor"; }
            @Override public String getName() { return "actor"; }
        };
        String pubDisabled = json.readTree(mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .header("Idempotency-Key", "pub-disabled")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws\",\"cwd_relative\":\".\"},"
                                + "\"ask_user_question_enabled\":false}"))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("id").asText();
        assertThat(jdbc.queryForObject("SELECT is_ask_user_question_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, tenant, pubDisabled)).isFalse();

        String pubOmitted = json.readTree(mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .header("Idempotency-Key", "pub-omitted")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws\",\"cwd_relative\":\".\"}}"))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("id").asText();
        assertThat(jdbc.queryForObject("SELECT is_ask_user_question_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, tenant, pubOmitted)).isTrue();

        // Omitted replay returns the same Session; adding explicit true changes the digest and conflicts.
        String pubOmittedReplay = json.readTree(mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .header("Idempotency-Key", "pub-omitted")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws\",\"cwd_relative\":\".\"}}"))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("id").asText();
        assertThat(pubOmittedReplay).isEqualTo(pubOmitted);
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .header("Idempotency-Key", "pub-omitted")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws\",\"cwd_relative\":\".\"},"
                                + "\"ask_user_question_enabled\":true}"))
                .andExpect(status().isConflict());

        // Idempotency conflict if key is reused with different ask_user_question_enabled.
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .header("Idempotency-Key", "pub-disabled")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws\",\"cwd_relative\":\".\"},"
                                + "\"ask_user_question_enabled\":true}"))
                .andExpect(status().isConflict());

        // Web Shell API: workspace-bound disabled, plus unbound disabled with initial input.
        String wsDisabledBody = "{\"idempotencyKey\":\"ws-disabled\",\"agentId\":\"qwen-code\","
                + "\"workspace\":{\"workspaceId\":\"ws\",\"cwdRelative\":\".\"},"
                + "\"askUserQuestionEnabled\":false}";
        String wsDisabled = json.readTree(mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(wsDisabledBody))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("sessionId").asText();
        assertThat(jdbc.queryForObject("SELECT is_ask_user_question_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, tenant, wsDisabled)).isFalse();

        String unboundDisabledBody = "{\"idempotencyKey\":\"unbound-disabled\",\"agentId\":\"qwen-code\","
                + "\"input\":[{\"type\":\"input_text\",\"text\":\"generate unattended report\"}],"
                + "\"askUserQuestionEnabled\":false}";
        var unboundDisabledNode = json.readTree(mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(unboundDisabledBody))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString());
        String unboundDisabled = unboundDisabledNode.path("sessionId").asText();
        String unboundDisabledTurn = unboundDisabledNode.path("turnId").asText();
        assertThat(unboundDisabledTurn).isNotBlank();
        assertThat(jdbc.queryForObject("SELECT is_ask_user_question_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, tenant, unboundDisabled)).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                Integer.class, tenant, unboundDisabled, unboundDisabledTurn)).isEqualTo(1);

        // Unbound idempotency conflict if key is reused with different askUserQuestionEnabled.
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"unbound-disabled\",\"agentId\":\"qwen-code\","
                                + "\"input\":[{\"type\":\"input_text\",\"text\":\"generate unattended report\"}],"
                                + "\"askUserQuestionEnabled\":true}"))
                .andExpect(status().isConflict());

        // Capability gate: older Harness refuses new askUserQuestionEnabled=false,
        // still allows replay of existing disabled workspace and unbound keys, and still allows true/omitted.
        SUPPORTS_ASK_USER_QUESTION_CONTROL.set(false);
        String wsDisabledReplay = json.readTree(mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(wsDisabledBody))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("sessionId").asText();
        assertThat(wsDisabledReplay).isEqualTo(wsDisabled);
        String unboundDisabledReplay = json.readTree(mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(unboundDisabledBody))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString()).path("sessionId").asText();
        assertThat(unboundDisabledReplay).isEqualTo(unboundDisabled);
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"ws-disabled-new\",\"agentId\":\"qwen-code\","
                                + "\"workspace\":{\"workspaceId\":\"ws\",\"cwdRelative\":\".\"},"
                                + "\"askUserQuestionEnabled\":false}"))
                .andExpect(status().isConflict());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"ws-true-old-harness\",\"agentId\":\"qwen-code\","
                                + "\"workspace\":{\"workspaceId\":\"ws\",\"cwdRelative\":\".\"},"
                                + "\"askUserQuestionEnabled\":true}"))
                .andExpect(status().isAccepted());
    }

    @Test
    void childSessionsInheritParentsAskUserQuestionSettingAndStoreReadsItBack() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/ask-user-control")));
        ManagedAgentStore store = VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new SdkHarnessRules());
        ManagedAgentService service = new ManagedAgentService(
                store, new RequestDigests(), mock(HarnessCoordinator.class), mockHarness, registry,
                new SdkHarnessRules());
        var tx = new TransactionTemplate(manager);

        var disabledParentAdmission = tx.execute(status -> service.createWorkspaceSession(tenant, "actor",
                "parent-disabled", "qwen-code", null, null, null, List.of(new InputBlock("input_text", "hi")),
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, null, null, null, null, null,
                false, null, null, null));
        String disabledParent = disabledParentAdmission.sessionId();
        assertThat(disabledParentAdmission.turnId()).isNotBlank();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=? AND turn_id=?",
                Integer.class, tenant, disabledParent, disabledParentAdmission.turnId())).isEqualTo(1);
        String enabledParent = tx.execute(status -> service.createWorkspaceSession(tenant, "actor",
                "parent-enabled", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."))).sessionId();

        assertThat(store.requireSession(tenant, disabledParent).askUserQuestionEnabled()).isFalse();
        assertThat(store.requireSession(tenant, enabledParent).askUserQuestionEnabled()).isTrue();
        var listed = store.listSessions(tenant, "actor", null, null, 20, "unarchived", null).sessions();
        assertThat(listed).filteredOn(s -> s.sessionId().equals(disabledParent))
                .singleElement().satisfies(s -> assertThat(s.askUserQuestionEnabled()).isFalse());
        assertThat(listed).filteredOn(s -> s.sessionId().equals(enabledParent))
                .singleElement().satisfies(s -> assertThat(s.askUserQuestionEnabled()).isTrue());

        String disabledChild = tx.execute(status -> store.insertChildSessionCommand(tenant, disabledParent,
                "child-of-disabled", "sha256:" + "1".repeat(64), "child", List.of(), null,
                new SessionLineage(disabledParent, disabledParent, "run-1", 1))).sessionId();
        String enabledChild = tx.execute(status -> store.insertChildSessionCommand(tenant, enabledParent,
                "child-of-enabled", "sha256:" + "2".repeat(64), "child", List.of(), null,
                new SessionLineage(enabledParent, enabledParent, "run-2", 1))).sessionId();

        assertThat(store.requireSession(tenant, disabledChild).askUserQuestionEnabled()).isFalse();
        assertThat(store.requireSession(tenant, enabledChild).askUserQuestionEnabled()).isTrue();

        SUPPORTS_ASK_USER_QUESTION_CONTROL.set(false);
        assertThatThrownBy(() -> tx.execute(status -> service.createSession(tenant, "actor",
                "unbound-old", "qwen-code", null, null, null, List.of(), null, null, false)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("unsupported_feature"));
    }
}
