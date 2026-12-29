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
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.RefusedGrant;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.SkillGrantDecision;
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
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository.PackagePermissions;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.NullNode;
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
import java.util.Optional;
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
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedSkillAllowedToolsTest {
    private static final String DIGEST = "a".repeat(64);

    @TempDir
    Path directory;

    private JdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;
    private ManagedAgentProperties properties;
    private JdbcManagedWorkspaceRegistry workspaces;
    private JdbcExtensionPackageRepository repository;
    private JdbcManagedExtensionRecordStore recordStore;
    private DefaultManagedExtensionPermissionPolicy policy;
    private ManagedSkillGrantAuthorizer authorizer;
    private ManagedExtensionPackageService packageService;
    private final ObjectMapper json = new ObjectMapper();
    private final SdkHarnessRules harnessRules = new SdkHarnessRules();

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:skill_grants_" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        txManager = new DataSourceTransactionManager(source);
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
        policy = new DefaultManagedExtensionPermissionPolicy(properties, harnessRules);
        authorizer = new ManagedSkillGrantAuthorizer(repository, workspaces, recordStore, policy, properties, json);
        var archives = new ManagedExtensionArchiveStore(properties);
        packageService = new ManagedExtensionPackageService(repository, workspaces, properties, archives, json);
        packageService.configureSkillGrantAuthorizer(authorizer);
    }

    @Test
    void defaultPolicyFailsClosedAndEvaluatesActorsSourcesRulesAndDangerousWildcards() {
        var context = new Context("tenant", "workspace", "session-1");
        var pin = new Pin("ext_" + UUID.randomUUID(), 1, DIGEST, null);
        var directOperator = new Publisher("operator", true, null);
        var revokedOperator = new Publisher("operator", false, null);
        var sourceBound = new Publisher("operator", true, "corp-catalog");

        // Disabled by default: portable -> policy_disabled, non-portable -> rule_unsupported.
        var disabled = policy.evaluateSkillAllowedTools(
                context, pin, directOperator, "ops:diag",
                List.of("Read", "Bash(git status)", "Edit(src/**)"));
        assertThat(disabled.permittedRules()).isEmpty();
        assertThat(disabled.refusedGrants()).containsExactly(
                new RefusedGrant("Read", ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED),
                new RefusedGrant("Bash(git status)", ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED),
                new RefusedGrant("Edit(src/**)", ManagedExtensionPermissionPolicy.REASON_RULE_UNSUPPORTED));
        String v0 = disabled.policyVersion();

        // Enable policy with wildcard allowed rules, explicit safe shell entries, and explicit deny rule.
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        properties.getExtensions().setSkillGrantAllowedSources(List.of("corp-catalog"));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("*", "Bash(git status)", "Bash(git diff:*)"));
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git push*)"));

        var enabled = policy.evaluateSkillAllowedTools(
                context, pin, directOperator, "ops:diag",
                List.of("Read", "Bash(git status)", "Bash(git diff:*)", "WebFetch(domain:example.com)",
                        "Bash(git push*)", "Bash(git push *)", "Bash(git push:*)", "Bash(git:*)",
                        "Shell(git push origin main)",
                        "Bash", "Bash(python *)", "Bash(/usr/bin/python3 *)", "Bash(python:)",
                        "Bash(python script.py)", "Bash(npm test)", "Bash(npm *)", "Bash(make *)",
                        "Bash(command python3:*)", "Bash(/*)", "Bash(/usr/bin/*)", "Bash(py*)",
                        "Bash(node -e 'execSync(\"id\")')", "Agent", "Edit(src/**)"));
        assertThat(enabled.policyVersion()).isNotEqualTo(v0);
        assertThat(enabled.permittedRules()).containsExactly(
                "Read", "Bash(git status)", "Bash(git diff:*)", "WebFetch(domain:example.com)");
        assertThat(enabled.refusedGrants()).containsExactly(
                new RefusedGrant("Bash(git push*)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Bash(git push *)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Bash(git push:*)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Bash(git:*)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Shell(git push origin main)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Bash", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("Bash(python *)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(/usr/bin/python3 *)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(python:)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(python script.py)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(npm test)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(npm *)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(make *)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(command python3:*)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(/*)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(/usr/bin/*)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(py*)", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Bash(node -e 'execSync(\"id\")')", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Agent", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED),
                new RefusedGrant("Edit(src/**)", ManagedExtensionPermissionPolicy.REASON_RULE_UNSUPPORTED));

        // Explicit allowed-rules entry still permits a concrete command refused under wildcard "*".
        properties.getExtensions().setSkillGrantAllowedRules(List.of("Bash(python script.py)"));
        var explicitAllowed = policy.evaluateSkillAllowedTools(
                context, pin, directOperator, "ops:diag", List.of("Bash(python script.py)", "Bash(node -e 'x')"));
        assertThat(explicitAllowed.permittedRules()).containsExactly("Bash(python script.py)");
        assertThat(explicitAllowed.refusedGrants()).containsExactly(
                new RefusedGrant("Bash(node -e 'x')", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("*"));
        properties.getExtensions().setSkillGrantDeniedRules(List.of());
        var bareBash = policy.evaluateSkillAllowedTools(
                context, pin, directOperator, "ops:diag", List.of("Bash"));
        assertThat(bareBash.refusedGrants()).containsExactly(
                new RefusedGrant("Bash", ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED));
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git push*)"));

        // Publisher whose Workspace OPERATOR role was revoked is refused.
        var revoked = policy.evaluateSkillAllowedTools(
                context, pin, revokedOperator, "ops:diag", List.of("Read"));
        assertThat(revoked.permittedRules()).isEmpty();
        assertThat(revoked.refusedGrants()).containsExactly(
                new RefusedGrant("Read", ManagedExtensionPermissionPolicy.REASON_PUBLISHER_UNAUTHORIZED));

        // Source-bound package trusts allowedSources authoritatively.
        var sourced = policy.evaluateSkillAllowedTools(
                context, pin, sourceBound, "ops:diag", List.of("Read"));
        assertThat(sourced.permittedRules()).containsExactly("Read");
        var untrustedSource = policy.evaluateSkillAllowedTools(
                context, pin, new Publisher("operator", true, "untrusted-source"), "ops:diag", List.of("Read"));
        assertThat(untrustedSource.permittedRules()).isEmpty();
        assertThat(untrustedSource.refusedGrants()).containsExactly(
                new RefusedGrant("Read", ManagedExtensionPermissionPolicy.REASON_PUBLISHER_UNAUTHORIZED));
    }

    @Test
    void wildcardGuardRefusesAllShellMonitorAgentSkillAndExecRulesByToolClass() {
        var context = new Context("tenant", "workspace", "session-1");
        var pin = new Pin("ext_" + UUID.randomUUID(), 1, DIGEST, null);
        var operator = new Publisher("operator", true, null);
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("*"));
        properties.getExtensions().setSkillGrantDeniedRules(List.of());

        List<String> dangerousRules = List.of(
                "Bash(docker:*)", "Bash(podman:*)",
                "Bash(screen:*)", "Bash(tmux:*)",
                "Bash(at:*)", "Bash(batch:*)", "Bash(systemd-run:*)",
                "Bash(time:*)", "Bash(time sh:*)", "Bash(/usr/bin/time sh:*)",
                "Bash(script:*)", "Bash(chroot:*)", "Bash(unshare:*)",
                "Bash(flock:*)", "Bash(watch:*)",
                "Bash(python3.11 *)", "Bash(python3.12 *)", "Bash(/usr/bin/python3.11 *)",
                "Bash(ruby3.2 *)", "Bash(php8.3 *)", "Bash(node20 *)",
                "Bash(git status)", "Bash(git diff:*)", "Bash(rg *)",
                "Shell(git status)", "run_shell_command(git status)",
                "Monitor(git status)", "monitor(git diff:*)",
                "Bash", "Shell", "monitor", "Agent", "Task", "Skill", "Exec");
        List<String> safeRules = List.of("Read", "Grep", "Glob", "WebFetch(domain:example.com)", "mcp__github__repo_read");
        List<String> all = new java.util.ArrayList<>(safeRules);
        all.addAll(dangerousRules);

        var decision = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", all);
        assertThat(decision.permittedRules()).containsExactlyElementsOf(safeRules);
        assertThat(decision.refusedGrants()).containsExactlyElementsOf(
                dangerousRules.stream()
                        .map(rule -> new RefusedGrant(rule, ManagedExtensionPermissionPolicy.REASON_DANGEROUS_RULE_REFUSED))
                        .toList());
    }

    @Test
    void denyEquivalenceMirrorsCoreAliasesMetaCategoriesDomainsMcpAndShellGlobs() {
        var context = new Context("tenant", "workspace", "session-1");
        var pin = new Pin("ext_" + UUID.randomUUID(), 1, DIGEST, null);
        var operator = new Publisher("operator", true, null);
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));

        // Shell -> monitor coverage + word boundary preservation (explicit allowlist entries overridden by deny).
        List<String> shellRequested = List.of(
                "monitor(git push *)", "Monitor(git push *)", "monitor(git diff:*)",
                "Bash(git push *)", "Bash(git commit --amend)", "Bash(git commit2)");
        properties.getExtensions().setSkillGrantAllowedRules(shellRequested);
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git push*)", "Bash(git commit)"));
        var shellDecision = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", shellRequested);
        assertThat(shellDecision.permittedRules()).containsExactly("monitor(git diff:*)", "Bash(git commit2)");
        assertThat(shellDecision.refusedGrants()).extracting(RefusedGrant::rule).containsExactly(
                "monitor(git push *)", "Monitor(git push *)", "Bash(git push *)", "Bash(git commit --amend)");

        // Mid-specifier :* normalization and cross-wildcard glob intersection.
        List<String> midColonRequested = List.of(
                "Bash(git * --force)", "Bash(git * push *)", "Bash(git diff:*)", "Bash(ls -la)");
        properties.getExtensions().setSkillGrantAllowedRules(midColonRequested);
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git:* --force)", "Bash(git:* push:*)"));
        var midColonDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", midColonRequested);
        assertThat(midColonDeny.permittedRules()).containsExactly("Bash(ls -la)");
        assertThat(midColonDeny.refusedGrants()).extracting(RefusedGrant::rule).containsExactly(
                "Bash(git * --force)", "Bash(git * push *)", "Bash(git diff:*)");

        List<String> reverseColonRequested = List.of("Bash(git:* --force)", "Bash(git push *)");
        properties.getExtensions().setSkillGrantAllowedRules(reverseColonRequested);
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git * --force)"));
        var reverseLegacyColon = policy.evaluateSkillAllowedTools(
                context, pin, operator, "ops:diag", reverseColonRequested);
        assertThat(reverseLegacyColon.permittedRules()).isEmpty();
        assertThat(reverseLegacyColon.refusedGrants()).hasSize(2);

        properties.getExtensions().setSkillGrantAllowedRules(List.of("monitor(git push --force)"));
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash"));
        var bareBashDeny = policy.evaluateSkillAllowedTools(
                context, pin, operator, "ops:diag", List.of("monitor(git push --force)"));
        assertThat(bareBashDeny.permittedRules()).isEmpty();

        List<String> monitorDenyRequested = List.of("Bash(git push *)", "Bash(git diff:*)");
        properties.getExtensions().setSkillGrantAllowedRules(monitorDenyRequested);
        properties.getExtensions().setSkillGrantDeniedRules(List.of("monitor(git push*)"));
        var monitorDeny = policy.evaluateSkillAllowedTools(
                context, pin, operator, "ops:diag", monitorDenyRequested);
        assertThat(monitorDeny.permittedRules()).containsExactly("Bash(git diff:*)");
        assertThat(monitorDeny.refusedGrants()).extracting(RefusedGrant::rule).containsExactly("Bash(git push *)");

        // Read & Edit meta-categories in both directions.
        properties.getExtensions().setSkillGrantAllowedRules(List.of("*"));
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Read", "Edit"));
        var metaDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "read_file", "grep_search", "glob", "list_directory", "zoom_image", "Grep", "Glob",
                "edit", "write_file", "notebook_edit", "Write", "NotebookEdit", "replace",
                "WebFetch(domain:example.com)"));
        assertThat(metaDeny.permittedRules()).containsExactly("WebFetch(domain:example.com)");
        assertThat(metaDeny.refusedGrants()).hasSize(13);

        properties.getExtensions().setSkillGrantDeniedRules(List.of("grep_search", "write_file"));
        var reverseMetaDeny = policy.evaluateSkillAllowedTools(
                context, pin, operator, "ops:diag", List.of("Read", "Edit", "Glob", "notebook_edit"));
        assertThat(reverseMetaDeny.permittedRules()).containsExactly("Glob", "notebook_edit");
        assertThat(reverseMetaDeny.refusedGrants()).extracting(RefusedGrant::rule).containsExactly("Read", "Edit");

        // WebFetch domain & subdomain overlap in both directions (without suffix-boundary false matches).
        properties.getExtensions().setSkillGrantDeniedRules(List.of("WebFetch(domain:example.com)"));
        var parentDomainDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "WebFetch(domain:sub.example.com)", "web_fetch(domain:a.b.example.com)",
                "WebFetch(domain:*.example.com)", "WebFetch(domain:notexample.com)"));
        assertThat(parentDomainDeny.permittedRules()).containsExactly("WebFetch(domain:notexample.com)");
        assertThat(parentDomainDeny.refusedGrants()).hasSize(3);

        properties.getExtensions().setSkillGrantDeniedRules(List.of("WebFetch(domain:sub.example.com)"));
        var subDomainDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "WebFetch(domain:example.com)", "WebFetch(domain:*.example.com)",
                "WebFetch(domain:other.example.com)"));
        assertThat(subDomainDeny.permittedRules()).containsExactly("WebFetch(domain:other.example.com)");
        assertThat(subDomainDeny.refusedGrants()).extracting(RefusedGrant::rule)
                .containsExactly("WebFetch(domain:example.com)", "WebFetch(domain:*.example.com)");

        // MCP server-level equivalence in both directions without sibling-server collisions.
        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__github__*"));
        var mcpWildcardDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__github", "mcp__github__repo_read", "mcp__github__repo_*", "mcp__git", "mcp__git__status"));
        assertThat(mcpWildcardDeny.permittedRules()).containsExactly("mcp__git", "mcp__git__status");
        assertThat(mcpWildcardDeny.refusedGrants()).extracting(RefusedGrant::rule)
                .containsExactly("mcp__github", "mcp__github__repo_read", "mcp__github__repo_*");

        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__github"));
        var mcpBareServerDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__github__repo_read", "mcp__github__*", "mcp__git"));
        assertThat(mcpBareServerDeny.permittedRules()).containsExactly("mcp__git");
        assertThat(mcpBareServerDeny.refusedGrants()).extracting(RefusedGrant::rule)
                .containsExactly("mcp__github__repo_read", "mcp__github__*");

        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__github__repo_read"));
        var mcpExactToolDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__github", "mcp__github__*", "mcp__github__issue_list"));
        assertThat(mcpExactToolDeny.permittedRules()).containsExactly("mcp__github__issue_list");
        assertThat(mcpExactToolDeny.refusedGrants()).extracting(RefusedGrant::rule)
                .containsExactly("mcp__github", "mcp__github__*");

        // MCP cross-spelling equivalence (dots/colons normalize to '_' as in Core mcpSegmentSpellings).
        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__my_server__*"));
        var mcpNormalizedDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__my.server__tool", "mcp__my:server__tool", "mcp__my.server", "mcp__other.server__tool"));
        assertThat(mcpNormalizedDeny.permittedRules()).containsExactly("mcp__other.server__tool");
        assertThat(mcpNormalizedDeny.refusedGrants()).containsExactly(
                new RefusedGrant("mcp__my.server__tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("mcp__my:server__tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("mcp__my.server", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));

        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__my.server__*"));
        var mcpDottedWildcardDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__my_server__tool", "mcp__my_server", "mcp__other_server__tool"));
        assertThat(mcpDottedWildcardDeny.permittedRules()).containsExactly("mcp__other_server__tool");
        assertThat(mcpDottedWildcardDeny.refusedGrants()).containsExactly(
                new RefusedGrant("mcp__my_server__tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("mcp__my_server", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));

        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__my_server__my_tool"));
        var mcpCrossSpellingExactDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__my.server__my_tool", "mcp__my_server__my.tool", "mcp__my.server__other_tool"));
        assertThat(mcpCrossSpellingExactDeny.permittedRules()).containsExactly("mcp__my.server__other_tool");
        assertThat(mcpCrossSpellingExactDeny.refusedGrants()).containsExactly(
                new RefusedGrant("mcp__my.server__my_tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED),
                new RefusedGrant("mcp__my_server__my.tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));

        properties.getExtensions().setSkillGrantDeniedRules(List.of("mcp__my.server__tool"));
        var mcpReverseExactDeny = policy.evaluateSkillAllowedTools(context, pin, operator, "ops:diag", List.of(
                "mcp__my_server__tool", "mcp__my_server__other"));
        assertThat(mcpReverseExactDeny.permittedRules()).containsExactly("mcp__my_server__other");
        assertThat(mcpReverseExactDeny.refusedGrants()).containsExactly(
                new RefusedGrant("mcp__my_server__tool", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));

        // Bare trailing colon in shell specifiers stays literal as in Core parseRule (only ':*' rewrites to ' *').
        List<String> bareColonRequested = List.of("Bash(git: push *)", "Bash(git status)");
        properties.getExtensions().setSkillGrantAllowedRules(bareColonRequested);
        properties.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git:)"));
        var bareColonDeny = policy.evaluateSkillAllowedTools(
                context, pin, operator, "ops:diag", bareColonRequested);
        assertThat(bareColonDeny.permittedRules()).containsExactly("Bash(git status)");
        assertThat(bareColonDeny.refusedGrants()).containsExactly(
                new RefusedGrant("Bash(git: push *)", ManagedExtensionPermissionPolicy.REASON_RULE_NOT_PERMITTED));
    }

    @Test
    void persistsPublisherAndPermissionDeclarationsAndAuthorizesSessionAndPreview() throws Exception {
        byte[] archiveBytes = "archive-bytes".getBytes(StandardCharsets.UTF_8);
        String packageDigest = DigestUtils.sha256Hex(archiveBytes);
        String sourceDigest = DigestUtils.sha256Hex("raw-source".getBytes(StandardCharsets.UTF_8));
        var manifest = new Manifest(1, 1, "ops", "1.0.0", new Target("linux", "any"), List.of("skills"));
        Map<String, Object> inspectionMap = Map.of(
                "manifest", json.convertValue(manifest, Map.class),
                "fileCount", 1,
                "files", List.of("skills/diag/SKILL.md"),
                "truncated", false,
                "skills", List.of(Map.of(
                        "name", "ops:diag",
                        "description", "Run diagnostics",
                        "allowedTools", List.of("Read", "Bash(git status)", "Edit(src/**)"))),
                "mcpServers", List.of(),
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
                new ImportMetadata("skill", new Target("linux", "any"), sourceDigest, 1, null));

        // Preview while policy is disabled annotates refusedGrants.
        JsonNode preview = packageService.preview(
                "tenant", "operator", "workspace", encodedMeta,
                new ByteArrayInputStream("raw-source".getBytes(StandardCharsets.UTF_8)), 10);
        assertThat(preview.at("/skills/0/refusedGrants")).hasSize(3);
        assertThat(preview.at("/skills/0/refusedGrants/0/reason").asText())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_POLICY_DISABLED);
        assertThat(preview.at("/skills/0/refusedGrants/2/reason").asText())
                .isEqualTo(ManagedExtensionPermissionPolicy.REASON_RULE_UNSUPPORTED);

        // Import persists publisher_actor_id and permission_declarations_json even while policy is off.
        var op = packageService.importPackage(
                "tenant", "operator", "workspace", null, "import-key-1", encodedMeta,
                new ByteArrayInputStream("raw-source".getBytes(StandardCharsets.UTF_8)), 10);
        var pin = new Pin(op.extensionId(), op.revision(), op.packageDigest(), null);

        var storedPerms = repository.findPackagePermissions("tenant", "workspace", pin);
        assertThat(storedPerms).isPresent();
        assertThat(storedPerms.get().publisherActorId()).isEqualTo("operator");
        assertThat(storedPerms.get().permissionDeclarationsJson()).contains("Bash(git status)");

        // Enable policy -> authorizeSession grants portable allowed rules and inspection reflects remaining refusals.
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("Read", "Bash(git status)"));

        var auth = authorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin, pin));
        assertThat(auth.skills()).hasSize(1);
        assertThat(auth.skills().getFirst().permittedRules()).containsExactly("Read", "Bash(git status)");
        assertThat(auth.skills().getFirst().refusedGrants()).containsExactly(
                new RefusedGrant("Edit(src/**)", ManagedExtensionPermissionPolicy.REASON_RULE_UNSUPPORTED));

        JsonNode inspected = packageService.inspection("tenant", "operator", "workspace", pin);
        assertThat(inspected.at("/skills/0/refusedGrants")).hasSize(1);
        assertThat(inspected.at("/skills/0/refusedGrants/0/rule").asText()).isEqualTo("Edit(src/**)");

        // Older Harness lacking skill-allowed-tools/1 is rejected when policy is enabled and package declares allowedTools.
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
        when(oldHarness.supportsSkillAllowedTools()).thenReturn(false);
        var management = new ManagedExtensionManagementService(
                sessionStore, sessions, recordStore, packageService, json, oldHarness,
                mock(ManagedSessionSkills.class, call -> null));
        var applyCommand = json.createObjectNode().put("expectedConfigRevision", 0);
        applyCommand.putArray("extensions").addObject()
                .put("extensionId", pin.extensionId())
                .put("packageRevision", pin.packageRevision())
                .put("packageDigest", pin.packageDigest());
        assertThatThrownBy(() -> management.submit("tenant", "operator", "session-1", "apply-key-1", applyCommand))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });
        verify(oldHarness, never()).applyExtensions(anyString(), anyString(), any());

        // Custom ManagedExtensionPermissionPolicy SPI replaces default policy and drives capability gating cleanly.
        properties.getExtensions().setSkillAllowedToolsEnabled(false);
        ManagedExtensionPermissionPolicy customPolicy = new ManagedExtensionPermissionPolicy() {
            @Override
            public boolean isSkillAllowedToolsEnabled() {
                return true;
            }

            @Override
            public String version(String tenantId, String workspaceId) {
                return "custom:v2";
            }

            @Override
            public SkillGrantDecision evaluateSkillAllowedTools(
                    Context ctx, Pin p, Publisher pub, String skillName, List<String> rules) {
                return new SkillGrantDecision("custom:v2", List.of("Read"), List.of());
            }
        };
        var customAuthorizer = new ManagedSkillGrantAuthorizer(
                repository, workspaces, recordStore, customPolicy, properties, json);
        assertThat(customAuthorizer.isPolicyEnabled()).isTrue();
        var customAuth = customAuthorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(customAuth.policyVersion()).isEqualTo("custom:v2");
        assertThat(customAuth.skills().getFirst().permittedRules()).containsExactly("Read");
        properties.getExtensions().setSkillAllowedToolsEnabled(true);

        // Internal writer-authenticated /skill-grants:query controller delegates after writer auth.
        var jdbcStore = mock(JdbcManagedSessionStore.class);
        var controller = new ManagedSessionStoreController(jdbcStore, null, null, null);
        var tenant = new TenantContext("tenant", "operator");
        var query = new ManagedSessionStoreController.SkillGrantsQuery("workspace", "writer-1", 1, List.of(pin));
        assertThat(controller.skillGrants(tenant, "session-1", "writer-token", query))
                .isEqualTo(NullNode.getInstance());
        ReflectionTestUtils.setField(controller, "skillGrantAuthorizer", authorizer);
        assertThat(controller.skillGrants(tenant, "session-1", "writer-token", query)).isEqualTo(auth);
        verify(jdbcStore, org.mockito.Mockito.times(2))
                .authorizeOrdinaryReadOnly(anyString(), anyString(), anyString(), any());
    }

    @Test
    void startupPropertyValidationRejectsMalformedRulesAndAllowsWildcardAllowRule() {
        var valid = new ManagedAgentProperties();
        valid.getExtensions().setSkillGrantAllowedRules(List.of("*", "Read", "Bash(git status)"));
        valid.getExtensions().setSkillGrantDeniedRules(List.of("Bash(git push*)"));
        valid.getExtensions().validate();

        var invalidAllow = new ManagedAgentProperties();
        invalidAllow.getExtensions().setSkillGrantAllowedRules(List.of("Edit(src/**)"));
        assertThatThrownBy(() -> invalidAllow.getExtensions().validate())
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("skill-grant-allowed-rules");

        var invalidDeny = new ManagedAgentProperties();
        invalidDeny.getExtensions().setSkillGrantDeniedRules(List.of("*"));
        assertThatThrownBy(() -> invalidDeny.getExtensions().validate())
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("skill-grant-denied-rules");
    }

    @Test
    void authorizeSessionShortCircuitsWhenDisabledAndLoadsActiveBundleLazily() {
        var mockRepo = mock(ExtensionPackageRepository.class);
        var mockWorkspaces = mock(ManagedWorkspaceRegistry.class);
        var mockRecords = mock(ManagedExtensionRecordStore.class);
        var pin = new Pin("ext_1", 1, DIGEST, null);
        var isolatedAuthorizer = new ManagedSkillGrantAuthorizer(
                mockRepo, mockWorkspaces, mockRecords, policy, properties, json);

        // Disabled by default: returns empty skills without touching DB, record store, or workspace access.
        var disabledSnapshot = isolatedAuthorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(disabledSnapshot.policyVersion()).startsWith("v1:");
        assertThat(disabledSnapshot.skills()).isEmpty();
        verifyNoInteractions(mockRepo, mockWorkspaces, mockRecords);

        // Enabled with requestedPins + persisted declarations: skips reading active bundle altogether.
        properties.getExtensions().setSkillAllowedToolsEnabled(true);
        properties.getExtensions().setSkillGrantAllowedActors(List.of("operator"));
        properties.getExtensions().setSkillGrantAllowedRules(List.of("Read"));
        when(mockRepo.findPackagePermissions("tenant", "workspace", pin)).thenReturn(Optional.of(
                new PackagePermissions("operator", null, "{\"schemaVersion\":1,\"skills\":{\"ops:diag\":[\"Read\"]}}")));
        when(mockWorkspaces.accessOf("tenant", "operator", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);

        var enabledSnapshot = isolatedAuthorizer.authorizeSession("tenant", "workspace", "session-1", List.of(pin));
        assertThat(enabledSnapshot.skills()).hasSize(1);
        assertThat(enabledSnapshot.skills().getFirst().permittedRules()).containsExactly("Read");
        verifyNoInteractions(mockRecords);
    }
}
