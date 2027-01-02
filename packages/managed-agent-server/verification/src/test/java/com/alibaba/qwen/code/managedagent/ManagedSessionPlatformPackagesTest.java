package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapters.extensions.FilePlatformPackageSource;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionManagementService;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Answers.RETURNS_DEFAULTS;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** Every new Session carries the deployment's packages, whoever creates it and whatever they select. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-platform-packages;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa",
        "spring.datasource.password=", "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
class ManagedSessionPlatformPackagesTest {
    private static final Target TARGET = new Target("linux", "any");
    private static volatile boolean extensionsSupported;
    @Autowired private MockMvc mvc;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private ManagedAgentStore store;
    @Autowired private JdbcManagedSessionSkills creations;
    @Autowired private ManagedAgentProperties properties;
    @Autowired private ManagedAgentService sessions;
    @Autowired private ManagedExtensionPackageService packages;
    @Autowired private ExtensionPackageRepository repository;
    @TestBean(methodName = "createHarness") private HarnessConnector harness;
    @TempDir private Path directory;
    private final Map<String, Object> previousStore = new LinkedHashMap<>();
    private String tenant;

    @TestConfiguration
    static class Secrets {
        @Bean
        SecretProtector extensionSettingsProtector() { return new AesGcmSecretProtector("key", new byte[32]); }
    }

    static HarnessConnector createHarness() {
        return mock(HarnessConnector.class, call -> switch (call.getMethod().getName()) {
            case "supportsSessionExtensions" -> extensionsSupported;
            case "supportsSessionSkills", "supportsPublicChildAgents" -> true;
            case "supportsLifecycle" -> call.getArguments().length == 1
                    && List.of("hosted-workspace-shell/1", "hosted-workspace-external-files/1").contains(call.getArgument(0));
            default -> RETURNS_DEFAULTS.answer(call);
        });
    }

    @BeforeEach
    void setup() throws Exception {
        tenant = UUID.randomUUID().toString();
        extensionsSupported = true;
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'ws', 1, 'storage', 'Test', 'config', 'policy', 'ACTIVE')", tenant);
        for (String actor : List.of("user", "publisher")) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, 'ws', ?, 'OPERATOR')",
                    tenant, actor.getBytes(StandardCharsets.UTF_8));
        }
        configureStore("workspaceShellEnabled", true);
        configureStore("workspaceChildAgentsEnabled", true);
        var extensions = properties.getExtensions();
        extensions.setEnabled(true);
        extensions.setSelfServiceEnabled(false);
        extensions.setArtifactDirectory(directory.resolve("artifacts").toString());
        extensions.setAllowedActors(List.of("publisher"));
        var preparer = mock(HarnessConnector.class);
        when(preparer.supportsPackagePreparation()).thenReturn(true);
        when(preparer.preparePackage(any(), any())).thenAnswer(call -> {
            InputStream input = call.getArgument(1);
            byte[] archive = input.readAllBytes();
            return new HarnessConnector.PreparedPackage(Map.of("packageDigest", DigestUtils.sha256Hex(archive),
                    "manifest", new Manifest(1, 1, "guard", "1.0.0", TARGET, List.of("hooks", "mcp", "agents"))),
                    new ByteArrayInputStream(archive));
        });
        packages.configurePreparation(preparer);
        platform("1", "guard one", "secret one");
    }

    @AfterEach
    void restore() {
        packages.configureSources(List.of());
        packages.configurePreparation(harness);
        properties.getExtensions().setEnabled(false);
        previousStore.forEach((field, value) ->
                VerificationFixtures.setAgentStoreField(AopTestUtils.getUltimateTargetObject(store), field, value));
    }

    @Test
    void aUserWithoutExtensionRightsGetsThePlatformPackages() throws Exception {
        for (boolean web : List.of(true, false)) {
            String omitted = create("user", request(), "omitted-" + web, web);
            assertThat(pins(omitted)).singleElement().satisfies(pin -> {
                assertThat(pin.packageDigest()).isEqualTo(DigestUtils.sha256Hex("guard one"));
                assertThat(repository.settingsValues(tenant, "ws", pin.extensionId(), pin.settingsRevision()))
                        .isEqualTo(Map.of("TOKEN", "secret one"));
            });
            var empty = request();
            empty.putArray("extensionPins");
            assertThat(pins(create("user", empty, "empty-" + web, web))).isEqualTo(pins(omitted));
        }
        assertThat(count("ma_extension_package")).isEqualTo(1);
        assertThat(count("ma_extension_settings")).isEqualTo(1);
        assertThat(packages.list(tenant, "publisher", "ws").extensions()).isEmpty();
        packages.configureSources(List.of());
        assertThat(creations.initialSelection(tenant, create("user", request(), "off", true))).isNull();
    }

    @Test
    void severalPackagesKeepTheirOwnSettings() throws Exception {
        Files.writeString(directory.resolve("docs.json"), "{\"TOKEN\":\"docs secret\"}");
        platform(List.of(item("guard", "1", "guard.json"), item("docs", "1", "docs.json")));
        for (String key : List.of("first", "second")) {
            assertThat(pins(create("user", request(), key, true)))
                    .extracting(pin -> repository.settingsValues(tenant, "ws", pin.extensionId(), pin.settingsRevision()))
                    .containsExactly(Map.of("TOKEN", "secret one"), Map.of("TOKEN", "docs secret"));
        }
        assertThat(count("ma_extension_settings")).isEqualTo(2);
    }

    @Test
    void onlyOnePlatformSourceIsAllowed() {
        var first = mock(ManagedPlatformPackageSource.class);
        var second = mock(ManagedPlatformPackageSource.class);
        when(first.id()).thenReturn("first");
        when(second.id()).thenReturn("second");
        assertThatThrownBy(() -> packages.configureSources(List.of(first, second)))
                .hasMessage("Only one Managed platform package source is allowed");
    }

    @Test
    void childAgentsStayOffBecauseTheyWouldRunWithoutThePlatformHooks() throws Exception {
        assertThat(store.requireSession(tenant, create("user", request(), "platform", true)).publicChildAgentsVersion()).isZero();
        packages.configureSources(List.of());
        assertThat(store.requireSession(tenant, create("user", request(), "ordinary", true)).publicChildAgentsVersion()).isEqualTo(1);
    }

    @Test
    void theCallersOwnPackagesAreAddedAndStillNeedTheCallersRights() throws Exception {
        var own = publishOwn("own bytes");
        var body = request();
        body.set("extensionPins", json.valueToTree(List.of(own)));
        submit("user", body, "without-rights", true).andExpect(status().isForbidden());
        assertThat(count("ma_session")).isZero();
        String session = create("publisher", body, "with-rights", true);
        var platform = pins(create("user", request(), "platform-only", true)).getFirst();
        assertThat(pins(session)).containsExactly(platform, own);
        body.set("extensionPins", json.valueToTree(List.of(platform)));
        submit("publisher", body, "same-package", true).andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("platform_package_conflict"));
    }

    @Test
    void aNewRevisionOrValueReachesNewSessionsOnly() throws Exception {
        String first = create("user", request(), "first", true);
        var original = pins(first).getFirst();
        platform("1", "guard one", "secret two");
        var rotated = pins(create("user", request(), "rotated", true)).getFirst();
        assertThat(rotated).isEqualTo(new Pin(original.extensionId(), 1, original.packageDigest(), 2L));
        assertThat(repository.settingsValues(tenant, "ws", rotated.extensionId(), 2)).isEqualTo(Map.of("TOKEN", "secret two"));
        platform("2", "guard two", "secret two");
        var upgraded = pins(create("user", request(), "upgraded", true)).getFirst();
        assertThat(upgraded).isEqualTo(new Pin(original.extensionId(), 2, DigestUtils.sha256Hex("guard two"), 2L));
        assertThat(pins(first)).containsExactly(original);
        platform("1", "guard one", null);
        assertThat(pins(create("user", request(), "rolled-back", true))).containsExactly(
                new Pin(original.extensionId(), 1, original.packageDigest(), null));

        platform("3", "guard three", null);
        Files.writeString(directory.resolve("guard.tar.gz"), "changed after startup");
        assertThat(create("user", request(), "first", true)).isEqualTo(first);
        submit("user", request(), "changed-bytes", true).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("platform_package_unavailable"));
        assertThat(count("ma_session")).isEqualTo(4);
    }

    @Test
    void aSessionThatCannotRunThePackagesIsNotCreated() throws Exception {
        var unbound = request();
        unbound.remove("workspace");
        extensionsSupported = false;
        submit("user", request(), "old-harness", true).andExpect(unsupported());
        extensionsSupported = true;
        configureStore("workspaceShellEnabled", false);
        for (boolean web : List.of(true, false)) {
            submit("user", request(), "files-" + web, web).andExpect(unsupported());
            submit("user", unbound, "unbound-" + web, web).andExpect(unsupported());
        }
        assertThat(count("ma_session")).isZero();
        packages.configureSources(List.of());
        create("user", request(), "files", true);
        create("user", unbound, "unbound", true);
    }

    @Test
    void aRequestedExternalProfileThatCannotRunThePackagesIsRefused() throws Exception {
        Object target = AopTestUtils.getUltimateTargetObject(sessions);
        var body = request().put("toolProfile", "hosted-workspace-external-files/1");
        ReflectionTestUtils.setField(target, "externalWorkspaceEnabled", true);
        try {
            submit("user", body, "external", true).andExpect(unsupported());
        } finally {
            ReflectionTestUtils.setField(target, "externalWorkspaceEnabled", false);
        }
    }

    @Test
    void laterChangesKeepThePlatformPins() throws Exception {
        var own = publishOwn("own bytes");
        String sessionId = create("publisher", request(), "session", true);
        var platform = pins(sessionId).getFirst();
        platform("2", "guard two", "secret one");
        var policies = mock(SessionPolicyStore.class);
        var session = store.requireSession(tenant, sessionId);
        when(policies.requireExtensionManagement(anyString(), anyString(), anyString(), anyString(), anyBoolean())).thenReturn(session);
        var applying = mock(HarnessConnector.class);
        when(applying.supportsSessionExtensions()).thenReturn(true);
        var management = new ManagedExtensionManagementService(policies, mock(ManagedAgentService.class),
                mock(ManagedExtensionRecordStore.class), packages, json, applying, creations);
        for (var refused : List.of(List.of(own), List.<Pin>of(),
                List.of(new Pin(platform.extensionId(), 1, platform.packageDigest(), null), own))) {
            assertThatThrownBy(() -> management.submit(tenant, "publisher", sessionId, "refused", apply(refused)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("platform_package_required");
                    });
        }
        verify(applying, never()).applyExtensions(anyString(), anyString(), any());
        when(applying.applyExtensions(anyString(), anyString(), any())).thenThrow(new IllegalStateException("applied"));
        assertThatThrownBy(() -> management.submit(tenant, "publisher", sessionId, "kept", apply(List.of(own, platform))))
                .hasMessage("applied");
        assertThatThrownBy(() -> management.submit(tenant, "user", sessionId, "without-rights", apply(List.of(platform))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(403));
    }

    @Test
    void callersCannotImportOrConfigureAPlatformPackage() throws Exception {
        Pin platform = pins(create("user", request(), "session", true)).getFirst();
        String extensionId = platform.extensionId();
        properties.getExtensions().setSelfServiceEnabled(true);
        var command = Map.of("reference", Map.of("providerId", "platform-packages", "kind", "extension", "resourceId", "guard", "revision", "1"),
                "target", TARGET);
        mvc.perform(post("/v1/agents/workspaces/ws/extensions/source-imports").principal(actor("publisher"))
                        .header(TenantContextFilter.HEADER, tenant).header("Idempotency-Key", "import")
                        .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(command)))
                .andExpect(status().isNotFound());
        assertThatThrownBy(() -> packages.get(tenant, "publisher", "ws", extensionId,
                platform.packageRevision(), platform.packageDigest()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> packages.settings(tenant, "publisher", "ws", extensionId))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> packages.saveSettings(tenant, "publisher", "ws", extensionId, "save-unlisted",
                new SettingsCommand(1, Map.of("TOKEN", "hijack"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        jdbc.update("UPDATE ma_extension_package SET is_catalog_listed = 1 WHERE tenant_id = ? AND extension_id = ?",
                tenant, extensionId);
        assertThatThrownBy(() -> packages.settings(tenant, "publisher", "ws", extensionId))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> packages.saveSettings(tenant, "publisher", "ws", extensionId, "save-listed",
                new SettingsCommand(1, Map.of("TOKEN", "hijack"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThat(repository.settingsValues(tenant, "ws", extensionId, 1)).isEqualTo(Map.of("TOKEN", "secret one"));
    }

    private void platform(String revision, String archive, String token) throws IOException {
        Files.writeString(directory.resolve("guard.tar.gz"), archive);
        Files.writeString(directory.resolve("guard.json"), json.writeValueAsString(token == null ? Map.of() : Map.of("TOKEN", token)));
        platform(List.of(item("guard", revision, "guard.json")));
    }

    private static Map<String, Object> item(String id, String revision, String settings) {
        return Map.of("id", id, "revision", revision, "archive", "guard.tar.gz", "target", TARGET, "settings", settings);
    }

    private void platform(List<Map<String, Object>> items) throws IOException {
        Files.writeString(directory.resolve("packages.json"), json.writeValueAsString(Map.of("packages", items)));
        properties.getExtensions().setPlatformPackagesFile(directory.resolve("packages.json").toString());
        var source = new FilePlatformPackageSource(properties);
        properties.getExtensions().setPlatformPackagesFile("");
        packages.configureSources(List.of(source));
    }

    private Pin publishOwn(String content) throws IOException {
        byte[] archive = content.getBytes(StandardCharsets.UTF_8);
        var published = packages.publish(tenant, "publisher", "ws", null, DigestUtils.sha256Hex(archive), "publication",
                new Manifest(1, 1, "own", "1.0", TARGET, List.of("context")), new ByteArrayInputStream(archive));
        return new Pin(published.extensionId(), 1, published.packageDigest(), null);
    }

    private ObjectNode apply(List<Pin> pins) {
        var command = json.createObjectNode().put("expectedConfigRevision", 1);
        command.set("extensions", json.valueToTree(pins));
        return command;
    }

    private List<Pin> pins(String session) {
        return json.convertValue(creations.initialSelection(tenant, session).get("extensions"), new TypeReference<>() { });
    }

    private int count(String table) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM " + table + " WHERE tenant_id = ?", Integer.class, tenant);
    }

    private void configureStore(String field, Object value) {
        Object target = AopTestUtils.getUltimateTargetObject(store);
        previousStore.putIfAbsent(field, VerificationFixtures.agentStoreField(target, field));
        VerificationFixtures.setAgentStoreField(target, field, value);
    }

    private static org.springframework.test.web.servlet.ResultMatcher unsupported() {
        return result -> {
            status().isConflict().match(result);
            jsonPath("$.error.code").value("platform_packages_unsupported").match(result);
        };
    }

    private ObjectNode request() {
        var request = json.createObjectNode();
        request.putArray("input");
        request.putObject("workspace");
        return request;
    }

    private String create(String actor, ObjectNode body, String key, boolean web) throws Exception {
        var response = submit(actor, body, key, web).andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString();
        return json.readTree(response).required(web ? "sessionId" : "id").asText();
    }

    private ResultActions submit(String actor, ObjectNode body, String key, boolean web) throws Exception {
        var value = body.deepCopy().put(web ? "agentId" : "agent_id", "qwen-code");
        if (value.has("workspace")) {
            value.withObject("workspace").put(web ? "workspaceId" : "workspace_id", "ws");
        }
        if (web) {
            value.put("idempotencyKey", key);
        }
        return mvc.perform(post(web ? "/api/agent/web-shell/v1/sessions/create" : "/v1/agents/sessions")
                .principal(actor(actor)).header(TenantContextFilter.HEADER, tenant).header("Idempotency-Key", key)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(value)));
    }

    private AuthenticatedTenantActor actor(String id) {
        return new AuthenticatedTenantActor() {
            @Override public String tenantId() { return tenant; }
            @Override public String actorId() { return id; }
            @Override public String getName() { return id; }
        };
    }
}
