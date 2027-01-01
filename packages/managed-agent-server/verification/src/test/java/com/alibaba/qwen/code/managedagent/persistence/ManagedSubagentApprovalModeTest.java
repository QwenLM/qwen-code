package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ManagedSessionStoreController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Context;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Publisher;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.DefaultManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionManagementService;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.extensions.ManagedSkillGrantAuthorizer;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository.PackagePermissions;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedSubagentApprovalModeTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DIGEST = "a".repeat(64);
    private final SessionRecord parent = new SessionRecord("tenant", "parent", "agent", null, "Parent", "ACTIVE",
            null, null, 0, 0, 0, 0, 0, null, 0, new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
            "yolo", WorkspaceToolProfiles.SHELL);
    private JdbcTemplate jdbc;
    private JdbcManagedExtensionRecordStore records;

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:subagent-approval-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        records = new JdbcManagedExtensionRecordStore(jdbc);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref,"
                + " tool_profile, approval_mode, selected_approval_mode, approval_revision)"
                + " VALUES ('tenant', 'parent', 'agent', 'ACTIVE', 0, 0,"
                + " 'workspace', 1, 'storage', '.', 'config', 1, 'config', 'policy', ?, 'yolo', 'yolo', 2)",
                WorkspaceToolProfiles.SHELL);
        String capability = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", capability, "session");
        String request = RuntimeRequestKeys.requestKey(new RuntimeProvisionRequest(scope, "parent"));
        jdbc.update("INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id, workspace_generation,"
                + " canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind, storage_id,"
                + " last_generation, active_binding_id) VALUES (?, 'tenant', 'workspace', '1', '/workspace', ?,"
                + " 'session', 'parent', 'local-process', 'storage', 1, 'binding')", request, capability);
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, runtime_instance_id, runtime_lease_id,"
                + " attestation_generation, is_drain_requested, operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, 'tenant', 'workspace', '1', '/workspace', ?, 'session', 'parent',"
                + " 'local-process', 'storage', 1, 'READY', 'worker', 'lease', 1, FALSE, 0, 1, 0)",
                request, RuntimeRequestKeys.scopeKey(scope), capability);
    }

    @Test
    void policyFailsClosedAndComputesMonotonicEffectiveModesAndStartupValidation() throws Exception {
        var props = new ManagedAgentProperties();
        var policy = new DefaultManagedExtensionPermissionPolicy(props, new SdkHarnessRules());
        var ctx = new Context("tenant", "workspace", "parent");
        var pin = new Pin("ext_sql", 1, DIGEST, null);
        var operator = new Publisher("operator", true, null);
        var revoked = new Publisher("operator", false, null);

        var disabled = policy.evaluateSubagentApprovalMode(ctx, pin, operator, "sql:reviewer", "auto-edit");
        assertThat(disabled.maxApprovalMode()).isEqualTo("default");
        assertThat(disabled.refusedReason()).isEqualTo(ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED);
        var narrowWhileDisabled = policy.evaluateSubagentApprovalMode(ctx, pin, operator, "sql:reviewer", "default");
        assertThat(narrowWhileDisabled.maxApprovalMode()).isEqualTo("default");
        assertThat(narrowWhileDisabled.refusedReason()).isNull();
        String v0 = disabled.policyVersion();

        props.getExtensions().setSubagentApprovalModeEnabled(true);
        props.getExtensions().setSubagentApprovalModeAllowedActors(List.of("operator"));
        props.getExtensions().setSubagentApprovalModeMax("auto-edit");
        props.getExtensions().validate();

        var allowed = policy.evaluateSubagentApprovalMode(ctx, pin, operator, "sql:reviewer", "auto-edit");
        assertThat(allowed.policyVersion()).isNotEqualTo(v0);
        assertThat(allowed.maxApprovalMode()).isEqualTo("auto-edit");
        assertThat(allowed.refusedReason()).isNull();

        var capped = policy.evaluateSubagentApprovalMode(ctx, pin, operator, "sql:reviewer", "yolo");
        assertThat(capped.maxApprovalMode()).isEqualTo("auto-edit");
        assertThat(capped.refusedReason()).isEqualTo(ManagedExtensionPermissionPolicy.REASON_MODE_NOT_PERMITTED);

        var revokedDecision = policy.evaluateSubagentApprovalMode(ctx, pin, revoked, "sql:reviewer", "auto-edit");
        assertThat(revokedDecision.maxApprovalMode()).isEqualTo("default");
        assertThat(revokedDecision.refusedReason())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_PUBLISHER_UNAUTHORIZED);

        // Verify permission declarations extraction, capability detection, and Session authorization snapshot.
        var repo = mock(ExtensionPackageRepository.class);
        var workspaces = mock(ManagedWorkspaceRegistry.class);
        when(workspaces.accessOf("tenant", "operator", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        var authorizer = new ManagedSkillGrantAuthorizer(repo, workspaces, records, policy, props, JSON);
        ObjectNode preparedDescriptor = JSON.createObjectNode();
        preparedDescriptor.putObject("inspection").putArray("skills");
        preparedDescriptor.putObject("subagentApprovalModes").put("sql:reviewer", "auto-edit");
        String declarationsJson = authorizer.extractPermissionDeclarationsJson(preparedDescriptor);
        assertThat(declarationsJson).contains("\"subagents\"").contains("\"auto-edit\"");
        when(repo.findPackagePermissions("tenant", "workspace", pin))
                .thenReturn(Optional.of(new PackagePermissions("operator", null, declarationsJson)));
        assertThat(authorizer.hasDeclaredSubagentApprovalMode("tenant", "workspace", List.of(pin))).isTrue();
        var authSnapshot = authorizer.authorizeSession("tenant", "workspace", "parent", List.of(pin), false, true);
        assertThat(authSnapshot.subagents()).singleElement().satisfies(entry -> {
            assertThat(entry.agentName()).isEqualTo("sql:reviewer");
            assertThat(entry.maxApprovalMode()).isEqualTo("auto-edit");
        });

        // Mixed-fleet compatibility: a pre-PR Harness query omitting includeSubagents receives Skill grants
        // with no subagents key even when subagent-approval-mode-enabled=true, while includeSubagents=true receives both.
        props.getExtensions().setSkillAllowedToolsEnabled(true);
        props.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        props.getExtensions().setSkillGrantAllowedRules(List.of("Read"));
        String combinedDeclarations = "{\"schemaVersion\":1,\"skills\":{\"ops:diag\":[\"Read\"]},"
                + "\"subagents\":{\"sql:reviewer\":\"auto-edit\"}}";
        when(repo.findPackagePermissions("tenant", "workspace", pin))
                .thenReturn(Optional.of(new PackagePermissions("operator", null, combinedDeclarations)));
        var jdbcStore = mock(JdbcManagedSessionStore.class);
        var controller = new ManagedSessionStoreController(jdbcStore, null, null, null);
        ReflectionTestUtils.setField(controller, "skillGrantAuthorizer", authorizer);
        var tenant = new TenantContext("tenant", "operator");

        var legacyQuery = JSON.readValue(
                JSON.writeValueAsString(Map.of(
                        "workspaceId", "workspace",
                        "writerId", "writer-1",
                        "writerGeneration", 1,
                        "pins", List.of(pin))),
                ManagedSessionStoreController.SkillGrantsQuery.class);
        assertThat(legacyQuery.includeSubagents()).isNull();
        var legacyResponse = (ManagedSkillGrantAuthorizer.AuthorizationSnapshot)
                controller.skillGrants(tenant, "parent", "writer-token", legacyQuery);
        assertThat(legacyResponse.skills()).singleElement()
                .satisfies(skill -> assertThat(skill.permittedRules()).containsExactly("Read"));
        assertThat(legacyResponse.subagents()).isEmpty();
        assertThat(JSON.writeValueAsString(legacyResponse)).doesNotContain("subagents");

        var capableQuery = JSON.readValue(
                JSON.writeValueAsString(Map.of(
                        "workspaceId", "workspace",
                        "writerId", "writer-1",
                        "writerGeneration", 1,
                        "pins", List.of(pin),
                        "includeSubagents", true)),
                ManagedSessionStoreController.SkillGrantsQuery.class);
        assertThat(capableQuery.includeSubagents()).isTrue();
        var capableResponse = (ManagedSkillGrantAuthorizer.AuthorizationSnapshot)
                controller.skillGrants(tenant, "parent", "writer-token", capableQuery);
        assertThat(capableResponse.skills()).singleElement()
                .satisfies(skill -> assertThat(skill.permittedRules()).containsExactly("Read"));
        assertThat(capableResponse.subagents()).singleElement().satisfies(entry -> {
            assertThat(entry.agentName()).isEqualTo("sql:reviewer");
            assertThat(entry.maxApprovalMode()).isEqualTo("auto-edit");
        });

        // Monotonic cap matrix: min(declared, parent, policyMax); undeclared retains parent.
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("yolo", null, "default")).isEqualTo("yolo");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("yolo", "default", "default")).isEqualTo("default");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("yolo", "auto-edit", "default")).isEqualTo("default");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("yolo", "auto-edit", "auto-edit")).isEqualTo("auto-edit");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("default", "yolo", "yolo")).isEqualTo("default");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("auto-edit", "yolo", "yolo")).isEqualTo("auto-edit");
        assertThat(ManagedExtensionAgentLaunch.effectiveApprovalMode("yolo", "plan", "yolo")).isEqualTo("default");

        var invalid = new ManagedAgentProperties();
        invalid.getExtensions().setSubagentApprovalModeMax("superuser");
        assertThatThrownBy(() -> invalid.getExtensions().validate())
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("subagent-approval-mode-max");
    }

    @Test
    void enforcesParentAndPolicyCapsDuringExtensionSubagentLaunchAdmission() throws Exception {
        ObjectNode contributions = JSON.createObjectNode();
        contributions.putArray("skills");
        contributions.putArray("commands");
        contributions.putObject("mcpServers");
        var agents = contributions.putArray("agents");
        agents.addObject().put("name", "sql:default-reviewer").put("description", "Review SQL")
                .put("systemPrompt", "Review SQL.").put("approvalMode", "default");
        agents.addObject().put("name", "sql:auto-editor").put("description", "Edit SQL")
                .put("systemPrompt", "Edit SQL.").put("approvalMode", "auto-edit");
        agents.addObject().put("name", "sql:plain").put("description", "Plain SQL")
                .put("systemPrompt", "Plain SQL.");

        ObjectNode contribRef = storeContributions("res-contrib", contributions);
        ObjectNode owner = JSON.createObjectNode().put("executionMode", "developer-process-group");
        owner.putObject("runtime").put("bindingId", "binding").put("generation", "1").put("workspaceGeneration", "1");
        ObjectNode ownerRef = storeResource("res-owner", "managed-extension-root", owner);

        ObjectNode pin = JSON.createObjectNode().put("extensionId", "ext_sql")
                .put("packageRevision", 1).put("packageDigest", DIGEST);
        ObjectNode bundle = JSON.createObjectNode().put("kind", "managed-extension-config-bundle").put("formatVersion", 1)
                .put("configRevision", 1);
        ObjectNode member = bundle.putArray("packages").addObject();
        member.set("pin", pin);
        member.set("contributionsRef", contribRef);
        ObjectNode bundleRef = storeResource("res-bundle", "managed-extension-config-bundle", bundle);
        ObjectNode stageAck1 = storeResource("res-stage-1", "managed-extension-ack", JSON.createObjectNode());
        ObjectNode stageAck2 = storeResource("res-stage-2", "managed-extension-ack", JSON.createObjectNode());
        ObjectNode enableAck1 = storeResource("res-enable-1", "managed-extension-ack", JSON.createObjectNode());
        ObjectNode enableAck2 = storeResource("res-enable-2", "managed-extension-ack", JSON.createObjectNode());

        String opId = "11111111-1111-4111-8111-111111111111";
        ObjectNode command = JSON.createObjectNode()
                .put("operationId", opId)
                .put("actorKey", DIGEST)
                .put("expectedRevision", 0);
        command.putArray("extensions").add(pin.deepCopy());
        ObjectNode config = JSON.createObjectNode()
                .put("kind", "hosted-extension-config")
                .put("formatVersion", 1)
                .put("mode", "apply")
                .put("phaseOperationId", opId)
                .put("configRevision", 1)
                .put("previousConfigRevision", 0)
                .put("phase", "active")
                .putNull("previousBundleRef")
                .putNull("restoresBundleRef")
                .putNull("error")
                .put("operationId", opId)
                .put("revision", 1)
                .putNull("previousRecordRef");
        config.set("command", command);
        config.set("bundleRef", bundleRef);
        config.set("rootSnapshotRef", ownerRef);
        config.putArray("stageAckRefs").add(stageAck1).add(stageAck2);
        config.putArray("enableAckRefs").add(enableAck1).add(enableAck2);
        ObjectNode configRef = storeResource("res-config", "managed-config_install", config);
        jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id, domain,"
                + " record_id, revision, record_resource_id, gmt_create, settled_at, first_sequence)"
                + " VALUES ('DOMAIN', 'tenant', 'workspace', 'parent', 'config_install', 'hosted-mcp-settings',"
                + " 1, ?, 0, 0, 1)",
                configRef.get("resourceId").asText());

        // 1. Subagent declaring approvalMode: default under yolo parent narrows to default without policy lookup.
        var unusedPackages = mock(ManagedExtensionPackageService.class);
        ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("default", "sql:default-reviewer", pin, bundleRef, contribRef), unusedPackages);
        verify(unusedPackages, never()).resolveSubagentMaxApprovalMode(
                anyString(), anyString(), anyString(), any(), anyString(), anyString());
        // Tampered launch claiming yolo for a default-declared subagent is rejected.
        assertThatThrownBy(() -> ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("yolo", "sql:default-reviewer", pin, bundleRef, contribRef), unusedPackages))
                .isInstanceOf(ManagedAgentException.class);

        // 2. Subagent declaring auto-edit under yolo parent is capped to default when policy denies elevation,
        //    and admitted as auto-edit when workspace policy allows auto-edit.
        assertThatThrownBy(() -> ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("auto-edit", "sql:auto-editor", pin, bundleRef, contribRef), null))
                .isInstanceOf(ManagedAgentException.class);
        var packages = mock(ManagedExtensionPackageService.class);
        when(packages.resolveSubagentMaxApprovalMode(anyString(), anyString(), anyString(), any(), anyString(), anyString()))
                .thenReturn("auto-edit");
        ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("auto-edit", "sql:auto-editor", pin, bundleRef, contribRef), packages);
        // A stricter client snapshot (e.g. stale cache before policy loosened) is safely admitted at default,
        // while tampering upward to yolo is still rejected.
        ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("default", "sql:auto-editor", pin, bundleRef, contribRef), packages);
        assertThatThrownBy(() -> ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("yolo", "sql:auto-editor", pin, bundleRef, contribRef), packages))
                .isInstanceOf(ManagedAgentException.class);

        // 3. When parent Session is default, even an auto-edit policy cannot let the subagent acquire auto-edit.
        jdbc.update("UPDATE ma_session SET approval_mode = 'default', selected_approval_mode = 'default'"
                + " WHERE tenant_id = 'tenant' AND session_id = 'parent'");
        assertThatThrownBy(() -> ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("auto-edit", "sql:auto-editor", pin, bundleRef, contribRef), packages))
                .isInstanceOf(ManagedAgentException.class);
        ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("default", "sql:auto-editor", pin, bundleRef, contribRef), packages);

        // 4. Undeclared subagent retains parent mode verbatim.
        jdbc.update("UPDATE ma_session SET approval_mode = 'yolo', selected_approval_mode = 'yolo'"
                + " WHERE tenant_id = 'tenant' AND session_id = 'parent'");
        ManagedExtensionAgentLaunch.require(jdbc, records, parent,
                launch("yolo", "sql:plain", pin, bundleRef, contribRef), null);

        // 5. Older Hosted Harness lacking subagent-approval-mode/1 is refused with 409 unsupported_feature on apply.
        var sessionStore = mock(SessionPolicyStore.class);
        var sessions = mock(ManagedAgentService.class);
        var oldHarness = mock(HarnessConnector.class);
        when(sessionStore.requireExtensionManagement(anyString(), anyString(), anyString(), anyString(), anyBoolean()))
                .thenReturn(parent);
        when(oldHarness.supportsSessionExtensions()).thenReturn(true);
        when(oldHarness.supportsSubagentApprovalMode()).thenReturn(false);
        when(packages.requiresSubagentApprovalModeCapability(anyString(), anyString(), anyList())).thenReturn(true);
        var management = new ManagedExtensionManagementService(
                sessionStore, sessions, records, packages, JSON, oldHarness,
                mock(ManagedSessionSkills.class, call -> null));
        var applyCommand = JSON.createObjectNode().put("expectedConfigRevision", 0);
        applyCommand.putArray("extensions").add(pin.deepCopy());
        assertThatThrownBy(() -> management.submit("tenant", "operator", "parent", "apply-subagent-1", applyCommand))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });
        verify(oldHarness, never()).applyExtensions(anyString(), anyString(), any());
    }

    private ObjectNode launch(String approvalMode, String agentName, ObjectNode pin,
            ObjectNode bundleRef, ObjectNode contribRef) {
        ObjectNode node = JSON.createObjectNode()
                .put("version", 2)
                .put("sourcePromptId", "prompt-1")
                .put("approvalMode", approvalMode)
                .put("approvalRevision", 2)
                .put("modelId", "qwen")
                .put("modelRevision", 1)
                .putNull("skillsRef");
        node.putObject("modelRoute").put("authType", "oauth")
                .put("endpointDigest", DIGEST).put("providerPin", DIGEST);
        ObjectNode ext = node.putObject("extensionAgent");
        ext.put("configRevision", 1);
        ext.set("bundleRef", bundleRef);
        ext.set("pin", pin);
        ext.set("contributionsRef", contribRef);
        ext.put("agentName", agentName);
        ext.putArray("toolNames").add("read_file");
        return node;
    }

    private ObjectNode storeContributions(String id, ObjectNode content) throws Exception {
        byte[] bytes = JSON.writeValueAsBytes(content);
        String digest = DigestUtils.sha256Hex(bytes);
        ObjectNode partRef = storeBytes(id + "-part", "managed-extension-contributions-part", bytes);
        ObjectNode manifest = JSON.createObjectNode()
                .put("kind", "managed-extension-contributions")
                .put("formatVersion", 1)
                .put("byteLength", bytes.length)
                .put("digest", digest);
        manifest.putArray("parts").add(partRef);
        return storeResource(id, "managed-extension-contributions", manifest);
    }

    private ObjectNode storeResource(String id, String kind, ObjectNode body) throws Exception {
        return storeBytes(id, kind, JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8));
    }

    private ObjectNode storeBytes(String id, String kind, byte[] bytes) {
        String digest = DigestUtils.sha256Hex(bytes);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                + " VALUES ('tenant', 'workspace', 'parent', ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 0)",
                id, kind, bytes.length, digest, bytes);
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind)
                .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
    }
}
