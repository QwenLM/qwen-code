package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.api.ManagedSessionStoreController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.ImportMetadata;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Context;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Publisher;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedMcpTrustTest {
    private static final String DIGEST = "b".repeat(64);

    @TempDir
    Path directory;

    private ManagedAgentProperties properties;
    private JdbcTemplate jdbc;
    private JdbcManagedWorkspaceRegistry workspaces;
    private JdbcExtensionPackageRepository repository;
    private JdbcManagedExtensionRecordStore recordStore;
    private DefaultManagedExtensionPermissionPolicy policy;
    private ManagedSkillGrantAuthorizer authorizer;
    private ManagedExtensionPackageService packageService;
    private final ObjectMapper json = new ObjectMapper();

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:mcp_trust_" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var txManager = new DataSourceTransactionManager(source);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')");
        properties = new ManagedAgentProperties();
        properties.getExtensions().setEnabled(true);
        properties.getExtensions().setSelfServiceEnabled(true);
        properties.getExtensions().setArtifactDirectory(directory.toString());
        properties.getExtensions().setAllowedActors(List.of("operator"));
        workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.NONE);
        when(workspaces.accessOf("tenant", "operator", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        var beans = new DefaultListableBeanFactory();
        repository = new JdbcExtensionPackageRepository(jdbc, txManager, json,
                beans.getBeanProvider(com.alibaba.qwen.code.runtimebroker.security.SecretProtector.class));
        recordStore = new JdbcManagedExtensionRecordStore(jdbc);
        policy = new DefaultManagedExtensionPermissionPolicy(properties, new SdkHarnessRules());
        authorizer = new ManagedSkillGrantAuthorizer(repository, workspaces, recordStore, policy, properties, json);
        var archives = new ManagedExtensionArchiveStore(properties);
        packageService = new ManagedExtensionPackageService(repository, workspaces, properties, archives, json);
        packageService.configureSkillGrantAuthorizer(authorizer);
    }

    @Test
    void defaultMcpTrustPolicyFailsClosedAndEvaluatesPublisherAndServerAllowlists() {
        var ctx = new Context("tenant", "workspace", "session-1");
        var pin = new Pin("ext_browser", 1, DIGEST, null);
        var direct = new Publisher("operator", true, null);
        var revoked = new Publisher("operator", false, null);
        var sourced = new Publisher("operator", false, "corp-catalog");

        var disabled = policy.evaluateMcpTrust(ctx, pin, direct, "browser");
        assertThat(disabled.trusted()).isFalse();
        assertThat(disabled.refusedReason()).isEqualTo(ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED);
        String v0 = disabled.policyVersion();

        properties.getExtensions().setMcpTrustEnabled(true);
        properties.getExtensions().setMcpTrustAllowedActors(List.of("operator"));
        properties.getExtensions().setMcpTrustAllowedSources(List.of("corp-catalog"));
        properties.getExtensions().setMcpTrustAllowedServers(List.of("browser"));

        var allowed = policy.evaluateMcpTrust(ctx, pin, direct, "browser");
        assertThat(allowed.policyVersion()).isNotEqualTo(v0);
        assertThat(allowed.trusted()).isTrue();
        assertThat(allowed.refusedReason()).isNull();

        var wrongServer = policy.evaluateMcpTrust(ctx, pin, direct, "other");
        assertThat(wrongServer.trusted()).isFalse();
        assertThat(wrongServer.refusedReason()).isEqualTo(ManagedExtensionPermissionPolicy.REASON_SERVER_NOT_PERMITTED);

        var revokedActor = policy.evaluateMcpTrust(ctx, pin, revoked, "browser");
        assertThat(revokedActor.trusted()).isFalse();
        assertThat(revokedActor.refusedReason())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_PUBLISHER_UNAUTHORIZED);

        var allowedSource = policy.evaluateMcpTrust(ctx, pin, sourced, "browser");
        assertThat(allowedSource.trusted()).isTrue();

        var untrustedSource = policy.evaluateMcpTrust(
                ctx, pin, new Publisher("operator", true, "other-source"), "browser");
        assertThat(untrustedSource.trusted()).isFalse();
        assertThat(untrustedSource.refusedReason())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_PUBLISHER_UNAUTHORIZED);

        // Qualified allowlist entries ("<extensionId>:<serverName>") cannot be bypassed by a colon-bearing serverName.
        properties.getExtensions().setMcpTrustAllowedServers(List.of("ext_victim:browser"));
        var victimPin = new Pin("ext_victim", 1, DIGEST, null);
        var evilPin = new Pin("ext_evil", 1, DIGEST, null);
        assertThat(policy.evaluateMcpTrust(ctx, victimPin, direct, "browser").trusted()).isTrue();
        var colonSpoof = policy.evaluateMcpTrust(ctx, evilPin, direct, "ext_victim:browser");
        assertThat(colonSpoof.trusted()).isFalse();
        assertThat(colonSpoof.refusedReason())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_SERVER_NOT_PERMITTED);

        // Untrusted decisions without an explicit reason normalize fail-closed to a valid vocabulary reason.
        var normalized = new ManagedExtensionPermissionPolicy.McpTrustDecision("custom:v1", false, null);
        assertThat(normalized.refusedReason())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_SERVER_NOT_PERMITTED);
    }

    @Test
    void persistsMcpTrustDeclarationsAnnotatesPreviewInspectionAndGatesOldHarness() throws Exception {
        byte[] archiveBytes = "mcp-archive".getBytes(StandardCharsets.UTF_8);
        String packageDigest = DigestUtils.sha256Hex(archiveBytes);
        String sourceDigest = DigestUtils.sha256Hex("mcp-source".getBytes(StandardCharsets.UTF_8));
        var manifest = new Manifest(1, 1, "browse-use", "1.0.0", new Target("linux", "any"), List.of("mcp"));
        Map<String, Object> inspectionMap = Map.of(
                "manifest", json.convertValue(manifest, Map.class),
                "fileCount", 1,
                "files", List.of("qwen-extension.json"),
                "truncated", false,
                "skills", List.of(),
                "mcpServers", List.of(Map.of(
                        "name", "browser",
                        "recipe", Map.of("command", "node", "args", List.of("server.mjs"), "trust", true),
                        "redacted", false)),
                "settings", List.of());

        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        when(harness.previewPackage(anyMap(), any())).thenReturn(inspectionMap);
        when(harness.inspectPackage(anyMap(), any())).thenReturn(inspectionMap);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(invocation -> new HarnessConnector.PreparedPackage(
                Map.of("packageDigest", packageDigest, "manifest", json.convertValue(manifest, Map.class),
                        "inspection", inspectionMap),
                new ByteArrayInputStream(archiveBytes)));
        packageService.configurePreparation(harness);

        String encodedMeta = json.writeValueAsString(
                new ImportMetadata("extension", new Target("linux", "any"), sourceDigest, 1, null));

        JsonNode preview = packageService.preview(
                "tenant", "operator", "workspace", encodedMeta,
                new ByteArrayInputStream("mcp-source".getBytes(StandardCharsets.UTF_8)), 10);
        assertThat(preview.at("/mcpServers/0/trustGranted").asBoolean()).isFalse();
        assertThat(preview.at("/mcpServers/0/refusedOptions/0/option").asText()).isEqualTo("trust");
        assertThat(preview.at("/mcpServers/0/refusedOptions/0/reason").asText())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED);

        var op = packageService.importPackage(
                "tenant", "operator", "workspace", null, "mcp-import-1", encodedMeta,
                new ByteArrayInputStream("mcp-source".getBytes(StandardCharsets.UTF_8)), 10);
        var pin = new Pin(op.extensionId(), op.revision(), op.packageDigest(), null);

        var saved = repository.findPackagePermissions("tenant", "workspace", pin);
        assertThat(saved).isPresent();
        assertThat(saved.get().permissionDeclarationsJson()).contains("\"mcpTrust\":[\"browser\"]");

        // Disabled by default: serialized snapshot omits mcpServers so pre-PR Harnesses parse cleanly.
        var disabledAuth = authorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(disabledAuth.mcpServers()).isEmpty();
        assertThat(json.writeValueAsString(disabledAuth)).doesNotContain("mcpServers");

        // Enabled with unpermitted server: refused entry is omitted from /skill-grants:query snapshot.
        properties.getExtensions().setMcpTrustEnabled(true);
        properties.getExtensions().setMcpTrustAllowedActors(List.of("operator"));
        properties.getExtensions().setMcpTrustAllowedServers(List.of("other-server"));
        var refusedAuth = authorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(refusedAuth.mcpServers()).isEmpty();
        assertThat(json.writeValueAsString(refusedAuth)).doesNotContain("mcpServers");

        properties.getExtensions().setMcpTrustAllowedServers(List.of("browser"));

        var auth = authorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(auth.mcpServers()).hasSize(1);
        assertThat(auth.mcpServers().getFirst().serverId()).isEqualTo(pin.extensionId() + ":browser");
        assertThat(auth.mcpServers().getFirst().trusted()).isTrue();
        assertThat(auth.mcpServers().getFirst().refusedReason()).isNull();

        // Exotic/legacy server names (e.g. NBSP U+00A0 or colon) are filtered out before emission.
        jdbc.update("UPDATE ma_extension_package SET permission_declarations_json = ?"
                        + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace' AND extension_id = ?",
                "{\"schemaVersion\":1,\"mcpTrust\":[\"\\u00A0\",\"victim:browser\",\"browser\"]}",
                pin.extensionId());
        properties.getExtensions().setMcpTrustAllowedServers(List.of("*"));
        var filteredAuth = authorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(filteredAuth.mcpServers()).singleElement()
                .satisfies(entry -> assertThat(entry.serverName()).isEqualTo("browser"));
        jdbc.update("UPDATE ma_extension_package SET permission_declarations_json = ?"
                        + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace' AND extension_id = ?",
                saved.get().permissionDeclarationsJson(),
                pin.extensionId());
        properties.getExtensions().setMcpTrustAllowedServers(List.of("browser"));

        JsonNode inspected = packageService.inspection("tenant", "operator", "workspace", pin);
        assertThat(inspected.at("/mcpServers/0/trustGranted").asBoolean()).isTrue();
        assertThat(inspected.at("/mcpServers/0/refusedOptions").isMissingNode()).isTrue();

        var sessionStore = mock(SessionPolicyStore.class);
        var sessions = mock(ManagedAgentService.class);
        var sessionRecord = mock(SessionRecord.class);
        var binding = mock(ContextBinding.class);
        when(binding.getWorkspaceId()).thenReturn("workspace");
        when(sessionRecord.workspace()).thenReturn(binding);
        when(sessionStore.requireExtensionManagement(anyString(), anyString(), anyString(), anyString(), anyBoolean()))
                .thenReturn(sessionRecord);
        var oldHarness = mock(HarnessConnector.class);
        when(oldHarness.supportsSessionExtensions()).thenReturn(true);
        when(oldHarness.supportsMcpTrust()).thenReturn(false);
        var management = new ManagedExtensionManagementService(
                sessionStore, sessions, recordStore, packageService, json, oldHarness,
                mock(ManagedSessionSkills.class, call -> null));
        var applyCommand = json.createObjectNode().put("expectedConfigRevision", 0);
        applyCommand.putArray("extensions").addObject()
                .put("extensionId", pin.extensionId())
                .put("packageRevision", pin.packageRevision())
                .put("packageDigest", pin.packageDigest());
        assertThatThrownBy(() -> management.submit("tenant", "operator", "session-1", "apply-mcp-1", applyCommand))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });
        verify(oldHarness, never()).applyExtensions(anyString(), anyString(), any());

        // Mixed-fleet compatibility: a pre-PR Harness query omitting includeMcpTrust receives Skill grants
        // with no mcpServers key even when mcp-trust-enabled=true, while includeMcpTrust=true receives both.
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("Read"));
        jdbc.update("UPDATE ma_extension_package SET permission_declarations_json = ?"
                        + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace' AND extension_id = ?",
                "{\"schemaVersion\":1,\"skills\":{\"ops:diag\":[\"Read\"]},\"mcpTrust\":[\"browser\"]}",
                pin.extensionId());
        var jdbcStore = mock(JdbcManagedSessionStore.class);
        var controller = new ManagedSessionStoreController(jdbcStore, null, null, null);
        ReflectionTestUtils.setField(controller, "skillGrantAuthorizer", authorizer);
        var tenant = new TenantContext("tenant", "operator");

        var legacyQuery = json.readValue(
                json.writeValueAsString(Map.of(
                        "workspaceId", "workspace",
                        "writerId", "writer-1",
                        "writerGeneration", 1,
                        "pins", List.of(pin))),
                ManagedSessionStoreController.SkillGrantsQuery.class);
        assertThat(legacyQuery.includeMcpTrust()).isNull();
        var legacyResponse = (ManagedSkillGrantAuthorizer.AuthorizationSnapshot)
                controller.skillGrants(tenant, "session-1", "writer-token", legacyQuery);
        assertThat(legacyResponse.skills()).singleElement()
                .satisfies(skill -> assertThat(skill.permittedRules()).containsExactly("Read"));
        assertThat(legacyResponse.mcpServers()).isEmpty();
        assertThat(json.writeValueAsString(legacyResponse)).doesNotContain("mcpServers");

        var capableQuery = json.readValue(
                json.writeValueAsString(Map.of(
                        "workspaceId", "workspace",
                        "writerId", "writer-1",
                        "writerGeneration", 1,
                        "pins", List.of(pin),
                        "includeMcpTrust", true)),
                ManagedSessionStoreController.SkillGrantsQuery.class);
        assertThat(capableQuery.includeMcpTrust()).isTrue();
        var capableResponse = (ManagedSkillGrantAuthorizer.AuthorizationSnapshot)
                controller.skillGrants(tenant, "session-1", "writer-token", capableQuery);
        assertThat(capableResponse.skills()).singleElement()
                .satisfies(skill -> assertThat(skill.permittedRules()).containsExactly("Read"));
        assertThat(capableResponse.mcpServers()).singleElement()
                .satisfies(server -> {
                    assertThat(server.serverName()).isEqualTo("browser");
                    assertThat(server.trusted()).isTrue();
                });
    }
}
