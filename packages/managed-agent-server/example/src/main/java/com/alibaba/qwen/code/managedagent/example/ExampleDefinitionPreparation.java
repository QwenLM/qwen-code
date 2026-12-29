package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.catalog.ManagedAgentDefinitionService;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

@Component
public final class ExampleDefinitionPreparation implements ApplicationRunner, HealthIndicator {
    static final String TENANT = "example";
    static final String ACTOR = "example-actor";
    static final String WORKSPACE = "example-workspace";
    static final String MCP_SERVER = "example-mcp";
    private static final Duration HARNESS_READY_TIMEOUT = Duration.ofSeconds(90);

    private final ManagedAgentDefinitionService definitions;
    private final ManagedExtensionPackageService packages;
    private final HarnessConnector harness;
    private final JdbcTemplate jdbc;
    private final WorkspaceStorageGuard storageGuard;
    private final ExternalStorageRegistrationStore externalRegistrations;
    private final ExternalWorkspaceMaterializationStore externalWorkspaces;
    private final boolean extensionsEnabled;
    private final String toolProfile;
    private final boolean mcpEnabled;
    private final String approvalMode;
    private final String provisioner;
    private final String boundSessionIsolationClass;
    private volatile AgentDefinition definition;
    private volatile List<Pin> extensionPins;

    ExampleDefinitionPreparation(ManagedAgentDefinitionService definitions,
            ManagedExtensionPackageService packages,
            HarnessConnector harness,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            WorkspaceStorageGuard storageGuard, ExternalStorageRegistrationStore externalRegistrations,
            ExternalWorkspaceMaterializationStore externalWorkspaces,
            @Value("${example.extensions-enabled:false}") boolean extensionsEnabled,
            @Value("${example.tool-profile:hosted-workspace-shell/1}") String toolProfile,
            @Value("${example.mcp-enabled:true}") boolean mcpEnabled,
            @Value("${example.approval-mode:default}") String approvalMode,
            @Value("${qwen.managed-agent.runtime-broker.provisioner:local-process}") String provisioner,
            @Value("${qwen.managed-agent.runtime-broker.bound-session-isolation-class:session}")
            String boundSessionIsolationClass) {
        this.definitions = definitions;
        this.packages = packages;
        this.harness = harness;
        this.jdbc = jdbc;
        this.storageGuard = storageGuard;
        this.externalRegistrations = externalRegistrations;
        this.externalWorkspaces = externalWorkspaces;
        this.extensionsEnabled = extensionsEnabled;
        this.toolProfile = toolProfile;
        this.mcpEnabled = mcpEnabled;
        this.approvalMode = approvalMode;
        this.provisioner = provisioner;
        this.boundSessionIsolationClass = boundSessionIsolationClass;
    }

    @Override
    public void run(ApplicationArguments arguments) throws IOException {
        prepareWorkspace();
        String profile = toolProfile;
        List<Map<String, Object>> mcpServers = mcpEnabled
                ? List.of(Map.of("server_id", MCP_SERVER, "server_revision", 1,
                        "definition_digest", mcpDefinitionDigest()))
                : List.of();
        List<Map<String, Object>> skills = WorkspaceToolProfiles.isExternal(profile) || extensionsEnabled
                ? List.of()
                : List.of(Map.of("name", "native-proof",
                        "description", "Prove that a native inline Skill was loaded.",
                        "body", "Return EXAMPLE_NATIVE_SKILL_LOADED to the caller.",
                        "base_directory", "."));
        definition = definitions.create(TENANT, "example-native-definition-v1",
                new AgentDefinitionRequest(Map.of(),
                        "Answer the user's request concisely.",
                        List.of(Map.of("type", "hosted_profile", "profile", profile)),
                        skills, mcpServers,
                        null, Map.of("approval_mode", approvalMode), null, Map.of()))
                .definition();
        if (extensionsEnabled) {
            awaitPackagePreparation();
            extensionPins = List.of(
                    importSource(ExampleExtensionSource.SKILL),
                    importSource(ExampleExtensionSource.SUITE));
        } else {
            extensionPins = List.of();
        }
    }

    private void awaitPackagePreparation() {
        long deadline = System.nanoTime() + HARNESS_READY_TIMEOUT.toNanos();
        while (!harness.supportsPackagePreparation()) {
            if (System.nanoTime() >= deadline) {
                throw new IllegalStateException(
                        "Timed out waiting for Hosted Harness package preparation capability.");
            }
            try {
                Thread.sleep(250L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Interrupted while waiting for Hosted Harness", interrupted);
            }
        }
    }

    private Pin importSource(com.alibaba.qwen.code.managedagent.contracts.extensions
            .ManagedExtensionSource.Reference reference) throws IOException {
        var command = new SourceImport(reference, new Target("linux", "any"));
        return packages.importSource(TENANT, ACTOR, WORKSPACE,
                "example-source-" + reference.kind() + "-" + reference.resourceId() + "-" + reference.revision(),
                command).pin();
    }

    private static String mcpDefinitionDigest() throws IOException {
        try (var program = Files.newInputStream(Path.of("/app/source-archives/example-mcp-server.mjs"))) {
            return DigestUtils.sha256Hex(program);
        }
    }

    private void prepareWorkspace() {
        if ("external-workspace".equals(provisioner)) {
            externalRegistrations.registerExternalStorage(TENANT, "example-external-files",
                    new ExternalStorageRegistration(
                            new ExternalStorageIdentity("example-provider", "example-external-worker", 1),
                            new StorageAlias(WORKSPACE, "/aliases/" + WORKSPACE,
                                    "/var/lib/qwen-managed-agent/workspace", boundSessionIsolationClass)));
            externalWorkspaces.materialize(TENANT, WORKSPACE, "Example Workspace", ACTOR,
                    "example-materialize-workspace", List.of());
            return;
        }
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state) VALUES (?, ?, 1, ?, ?,"
                        + " ?, ?, 'ACTIVE') ON DUPLICATE KEY UPDATE"
                        + " display_name = VALUES(display_name)",
                TENANT, WORKSPACE, WORKSPACE, "Example Workspace",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id,"
                        + " actor_id, role) VALUES (?, ?, ?, 'OPERATOR')"
                        + " ON DUPLICATE KEY UPDATE role = role",
                TENANT, WORKSPACE, ACTOR.getBytes(StandardCharsets.UTF_8));
        storageGuard.register(TENANT, WORKSPACE, "00000000-0000-4000-8000-000000000001");
    }

    @Override
    public Health health() {
        return definition != null && extensionPins != null ? Health.up().build() : Health.down().build();
    }

    AgentDefinition definition() {
        AgentDefinition current = definition;
        if (current == null) {
            throw new ManagedAgentException(503, "definition_preparing",
                    "The example Definition is still being prepared.");
        }
        return current;
    }

    List<Pin> extensionPins() {
        List<Pin> current = extensionPins;
        if (current == null) {
            throw new ManagedAgentException(503, "extensions_preparing",
                    "The example extensions are still being prepared.");
        }
        return current;
    }
}
