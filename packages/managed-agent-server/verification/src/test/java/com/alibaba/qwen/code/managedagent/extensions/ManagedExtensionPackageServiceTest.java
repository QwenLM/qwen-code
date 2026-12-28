package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.ImportMetadata;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedSkillCatalogSource;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedExtensionPackageServiceTest {
    @TempDir Path directory;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ManagedAgentProperties properties;
    private JdbcManagedWorkspaceRegistry workspaces;
    private ManagedExtensionArchiveStore archives;
    private DefaultListableBeanFactory beans;
    private ManagedExtensionPackageService service;
    private final ObjectMapper json = new ObjectMapper();
    private final Manifest manifest = new Manifest(1, 1, "complete", "1.0.0",
            new Target("linux", "any"), List.of("skills", "settings"));
    private final byte[] bytes = "immutable archive bytes".getBytes(java.nio.charset.StandardCharsets.UTF_8);

    @BeforeEach
    void setup() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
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
        when(workspaces.accessOf("tenant", "reader", "workspace")).thenReturn(WorkspaceAccess.READER);
        archives = new ManagedExtensionArchiveStore(properties);
        beans = new DefaultListableBeanFactory();
        beans.registerSingleton("secrets", new AesGcmSecretProtector("key", new byte[32]));
        service = service();
    }

    protected javax.sql.DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:extensions-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @Test
    void findsLatestPublishedListedPackageWithinScope() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        insertPackage("tenant", "workspace", id, 1, "PUBLISHED", true);
        var latest = insertPackage("tenant", "workspace", id, 2, "PUBLISHED", true);
        insertPackage("tenant", "workspace", id, 3, "PREPARING", true);
        insertPackage("tenant", "workspace", id, 4, "PUBLISHED", false);
        var otherTenant = insertPackage("other-tenant", "workspace", id, 5, "PUBLISHED", true);
        var otherWorkspace = insertPackage("tenant", "other-workspace", id, 6, "PUBLISHED", true);
        var repository = repository();
        var selected = repository.findLatestCatalogPackage("tenant", "workspace", id).orElseThrow();
        assertThat(selected.pin()).isEqualTo(latest);
        assertThat(selected.manifest().version()).isEqualTo("2");
        assertThat(selected.byteLength()).isEqualTo(bytes.length);
        assertThat(selected.source()).isNull();
        assertThat(repository.list("tenant", "workspace")).containsExactly(selected);
        assertThat(repository.findLatestCatalogPackage("other-tenant", "workspace", id).orElseThrow().pin()).isEqualTo(otherTenant);
        assertThat(repository.findLatestCatalogPackage("tenant", "other-workspace", id).orElseThrow().pin()).isEqualTo(otherWorkspace);
    }

    @Test
    void missingCatalogPackageKeepsNotFoundAndScopeIsolation() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        var repository = repository();
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id)).isEmpty();
        insertPackage("tenant", "workspace", id, 1, "PREPARING", true);
        insertPackage("tenant", "workspace", id, 2, "PUBLISHED", false);
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id)).isEmpty();
        assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("extension_package_not_found");
                });
        insertPackage("tenant", "workspace", id, 3, "PUBLISHED", true);
        assertThat(repository.findLatestCatalogPackage("other-tenant", "workspace", id)).isEmpty();
        assertThat(repository.findLatestCatalogPackage("tenant", "other-workspace", id)).isEmpty();
        when(workspaces.accessOf("other-tenant", "reader", "workspace")).thenReturn(WorkspaceAccess.READER);
        when(workspaces.accessOf("tenant", "reader", "other-workspace")).thenReturn(WorkspaceAccess.READER);
        assertThatThrownBy(() -> service.settings("other-tenant", "reader", "workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
        assertThatThrownBy(() -> service.settings("tenant", "reader", "other-workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
    }

    @Test
    void singlePackageLookupRetainsCatalogLimit() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        insertPackage("tenant", "workspace", id, 1, "PUBLISHED", true);
        var latest = insertPackage("tenant", "workspace", id, 2, "PUBLISHED", true);
        for (int index = 1; index < 256; index++) {
            insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        }
        insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PREPARING", true);
        insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", false);
        insertPackage("other-tenant", "workspace", id, 1, "PUBLISHED", true);
        insertPackage("tenant", "other-workspace", id, 1, "PUBLISHED", true);
        var repository = repository();
        assertThat(repository.list("tenant", "workspace")).hasSize(256);
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id).orElseThrow().pin()).isEqualTo(latest);
        assertThat(service.settings("tenant", "reader", "workspace", id).settingsRevision()).isZero();
        String missing = "ext_" + UUID.randomUUID();
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", missing)).isEmpty();
        var overflow = insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        assertThatThrownBy(() -> repository.list("tenant", "workspace"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_catalog_too_large"));
        jdbc.update("UPDATE ma_extension_package SET manifest_json = 'invalid' WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?",
                "tenant", "workspace", overflow.extensionId());
        for (String selected : List.of(id, missing)) {
            assertThatThrownBy(() -> repository.findLatestCatalogPackage("tenant", "workspace", selected))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("extension_catalog_too_large");
                    });
            assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", selected))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_catalog_too_large"));
        }
    }

    @Test
    void singlePackageOperationsDoNotReadOtherCatalogBodies() throws Exception {
        var unrelated = insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        jdbc.update("UPDATE ma_extension_package SET manifest_json = 'invalid', source_json = 'invalid' WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?",
                "tenant", "workspace", unrelated.extensionId());
        String digest = DigestUtils.sha256Hex(bytes);
        var first = service.publish("tenant", "operator", "workspace", null, digest, "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(service.settings("tenant", "reader", "workspace", first.extensionId()).settingsRevision()).isZero();
        assertThat(service.saveSettings("tenant", "operator", "workspace", first.extensionId(), "settings", new SettingsCommand(0, Map.of())).revision())
                .isEqualTo(1);
        assertThat(service.publish("tenant", "operator", "workspace", first.extensionId(), digest, "update", manifest, new ByteArrayInputStream(bytes)).revision())
                .isEqualTo(2);
        sourceProvider();
        String metadata = json.writeValueAsString(new ImportMetadata("extension", manifest.target(), digest, 1, null));
        assertThat(service.importPackage("tenant", "operator", "workspace", first.extensionId(), "import-update", metadata,
                new ByteArrayInputStream(bytes), bytes.length).revision()).isEqualTo(3);
        var imported = service.importSource("tenant", "operator", "workspace", "source-1",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target()));
        var updated = service.importSource("tenant", "operator", "workspace", "source-2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "2"), manifest.target()));
        assertThat(updated.pin().extensionId()).isEqualTo(imported.pin().extensionId());
        assertThat(updated.pin().packageRevision()).isEqualTo(2);
        assertThat(repository().findLatestCatalogPackage("tenant", "workspace", updated.pin().extensionId()).orElseThrow().source()).isEqualTo(updated.source());
        assertThatThrownBy(() -> service.list("tenant", "reader", "workspace")).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void duplicateProviderIdsRefuseStartup() {
        var first = mock(ManagedExtensionSource.class);
        var second = mock(ManagedExtensionSource.class);
        when(first.id()).thenReturn("business");
        when(second.id()).thenReturn("business");
        assertThatThrownBy(() -> service.configureSources(List.of(first, second))).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void pendingPublicationKeepsItsNamespaceAndRecoversUnknownStorageOutcome() throws Exception {
        sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        var imported = service.importSource("tenant", "operator", "workspace", "source", command);
        jdbc.update("UPDATE ma_extension_package SET state='PREPARING', byte_length=0");
        jdbc.update("UPDATE ma_extension_operation SET state='pending'");
        var pending = service.lookupSourceImport("tenant", "operator", "workspace", "source");
        assertThat(pending.state()).isEqualTo("pending");
        assertThat(pending.pin()).isNull();
        assertThat(pending.source()).isEqualTo(imported.source());
        var preparation = mock(HarnessConnector.class);
        when(preparation.supportsPackagePreparation()).thenReturn(true);
        var changed = new Manifest(1, 1, "another-name", "1.0", manifest.target(), manifest.components());
        when(preparation.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(changed, Map.class), "packageDigest", DigestUtils.sha256Hex(bytes)), new ByteArrayInputStream(bytes)));
        service.configurePreparation(preparation);
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "v2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "2"), manifest.target())))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_namespace_conflict"));
        sourceProvider();
        assertThat(service.importSource("tenant", "operator", "workspace", "source", command)).isEqualTo(imported);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
    }

    @Test
    void keepsAdmittedContentAndReceiptsAfterSourceRevocationAndProviderRestart() throws Exception {
        var provider = sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        var imported = service.importSource("tenant", "operator", "workspace", "source", command);
        assertThat(imported.source().sourceDigest()).isEqualTo(DigestUtils.sha256Hex("source-1"));
        assertThat(imported.pin().packageDigest()).isEqualTo(DigestUtils.sha256Hex(bytes));
        var frozen = service.authorizeSelection("tenant", "operator", "workspace", List.of(imported.pin()), List.of());
        org.mockito.Mockito.doThrow(new ManagedExtensionSource.Failure(ManagedExtensionSource.Failure.Reason.NOT_FOUND, null)).when(provider).resolve(any(), any());
        assertThat(service.list("tenant", "reader", "workspace").extensions()).isEmpty();
        assertThatThrownBy(() -> service.get("tenant", "reader", "workspace", imported.pin().extensionId(), 1, imported.pin().packageDigest()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> service.archive("tenant", "reader", "workspace", imported.pin().extensionId(), 1, imported.pin().packageDigest()))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", imported.pin().extensionId())).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", imported.pin().extensionId(), "settings", new SettingsCommand(0, Map.of())))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.authorizeSelection("tenant", "operator", "workspace", List.of(imported.pin()), List.of()))
                .isInstanceOf(ManagedAgentException.class);
        service.requireSelection("tenant", "operator", "workspace", List.of(imported.pin()), frozen);
        assertThatThrownBy(() -> service.requireSelection("tenant", "operator", "workspace", List.of(imported.pin())))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_selection_changed"));
        service = service();
        assertThat(service.importSource("tenant", "operator", "workspace", "source", command)).isEqualTo(imported);
        assertThat(service.lookupSourceImport("tenant", "operator", "workspace", "source")).isEqualTo(imported);
        try (var restored = service.resolvePin("tenant", "workspace", imported.pin())) {
            assertThat(Files.readAllBytes(restored.archive())).isEqualTo(bytes);
            assertThat(restored.descriptor().source()).isEqualTo(imported.source());
        }
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", imported.pin().extensionId(), imported.pin().packageDigest(),
                "binary-overwrite", manifest, new ByteArrayInputStream(bytes)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_source_conflict"));
        assertThatThrownBy(() -> service.lookupSourceImport("tenant", "reader", "workspace", "source")).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void compiledSkillMetadataFollowsTheExactPublishedPinAfterRestart() throws Exception {
        var provider = sourceProvider();
        var preparer = mock(HarnessConnector.class);
        when(preparer.supportsPackagePreparation()).thenReturn(true);
        when(preparer.preparePackage(anyMap(), any())).thenAnswer(call -> {
            InputStream stream = call.getArgument(1);
            byte[] content = stream.readAllBytes();
            String description = new String(content, StandardCharsets.UTF_8);
            return new HarnessConnector.PreparedPackage(Map.of("manifest", manifest, "packageDigest", DigestUtils.sha256Hex(content),
                    "standaloneSkill", new StandaloneSkill("complete:review", description, true, 4300)), new ByteArrayInputStream(content));
        });
        service.configurePreparation(preparer);
        var first = service.importSource("tenant", "operator", "workspace", "first", new SourceImport(
                new ManagedExtensionSource.Reference("business", "skill", "review", "1"), manifest.target())).pin();
        var second = service.importSource("tenant", "operator", "workspace", "second", new SourceImport(
                new ManagedExtensionSource.Reference("business", "skill", "review", "2"), manifest.target())).pin();
        var reloaded = repository();
        assertThat(second.extensionId()).isEqualTo(first.extensionId());
        assertThat(second.packageRevision()).isGreaterThan(first.packageRevision());
        assertThat(reloaded.standaloneSkill("tenant", "workspace", first)).isEqualTo(new StandaloneSkill("complete:review", "source-1", true, 4300));
        assertThat(reloaded.standaloneSkill("tenant", "workspace", second)).isEqualTo(new StandaloneSkill("complete:review", "source-2", true, 4300));
        var catalog = mock(ManagedSkillCatalogSource.class,
                org.mockito.AdditionalAnswers.delegatesTo(provider));
        var entry = new ManagedSkillCatalogSource.Entry(
                new ManagedExtensionSource.Reference("business", "skill", "review", "1"), manifest.target(), "review", "Review", true);
        org.mockito.Mockito.doReturn(List.of(entry)).when(catalog).catalog(any());
        service.configureSources(List.of(catalog));
        when(workspaces.accessOf("tenant", "peer", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        properties.getExtensions().setAllowedActors(List.of("operator", "peer"));
        assertThat(service.defaultSkillPins("tenant", "peer", "workspace", "old-default")).containsExactly(first);
        var unseen = new ManagedExtensionSource.Reference("business", "skill", "review", "0");
        org.mockito.Mockito.doReturn(List.of(new ManagedSkillCatalogSource.Entry(
                unseen, manifest.target(), "review", "Review", true))).when(catalog).catalog(any());
        var command = new SourceImport(unseen, manifest.target());
        String requestDigest = DigestUtils.sha256Hex(json.writeValueAsBytes(command));
        String sourceDigest = DigestUtils.sha256Hex("source-0");
        var pending = reloaded.preparePublish("tenant", "operator", "workspace", second.extensionId(), second.extensionId(),
                sourceDigest, "explicit-pending", requestDigest, json.writeValueAsString(manifest),
                new com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin(unseen, sourceDigest, requestDigest),
                new StandaloneSkill("complete:review", "source-0", true, 4300), false, write -> {});
        assertThat(pending.state()).isEqualTo("pending");
        var older = service.defaultSkillPins("tenant", "peer", "workspace", "unseen-default").getFirst();
        assertThat(older.packageRevision()).isNotEqualTo(pending.revision());
        assertThat(service.defaultSkillPins("tenant", "operator", "workspace", "same-default")).containsExactly(older);
        assertThat(reloaded.list("tenant", "workspace")).extracting(p -> p.pin()).containsExactly(second);
        assertThat(reloaded.get("tenant", "workspace", older).source().reference()).isEqualTo(unseen);
        var explicit = service.importSource("tenant", "operator", "workspace", "explicit-older",
                new SourceImport(unseen, manifest.target())).pin();
        assertThat(reloaded.list("tenant", "workspace")).extracting(p -> p.pin()).containsExactly(explicit);
        assertThat(reloaded.standaloneSkill("another-tenant", "workspace", first)).isNull();
        assertThat(reloaded.standaloneSkill("tenant", "workspace", new Pin(
                first.extensionId(), first.packageRevision(), second.packageDigest(), null))).isNull();
    }

    @Test
    void retainsIntentBeforeSourceFailureAndRejectsChangedKeysAndRevisionBytes() throws Exception {
        var provider = sourceProvider();
        var reference = new ManagedExtensionSource.Reference("business", "extension", "suite_1", "1");
        var command = new SourceImport(reference, manifest.target());
        org.mockito.Mockito.doThrow(new IOException("OSS unavailable")).when(provider).open(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_source_unavailable");
                });
        var pending = service.lookupSourceImport("tenant", "operator", "workspace", "source");
        assertThat(pending.state()).isEqualTo("pending");
        assertThat(pending.pin()).isNull();
        assertThat(pending.reference()).isEqualTo(reference);
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source",
                new SourceImport(reference, new Target("darwin", "any"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        org.mockito.Mockito.doAnswer(call -> new ByteArrayInputStream("source-1".getBytes(StandardCharsets.UTF_8))).when(provider).open(any(), any());
        var first = service.importSource("tenant", "operator", "workspace", "source", command);
        var second = service.importSource("tenant", "operator", "workspace", "v2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "extension", "suite_1", "2"), manifest.target()));
        assertThat(second.pin().extensionId()).isEqualTo(first.pin().extensionId());
        assertThat(second.pin().packageRevision()).isEqualTo(2);
        org.mockito.Mockito.doAnswer(call -> new ByteArrayInputStream("different".getBytes(StandardCharsets.UTF_8))).when(provider).open(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "drift", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_source_conflict"));
        jdbc.update("UPDATE ma_extension_package SET source_json = 'null'");
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", first.pin())).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void concurrentImportsReserveOnePublicationAndNeverCallBusinessInSqlTransaction() throws Exception {
        sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var left = executor.submit(() -> service.importSource("tenant", "operator", "workspace", "source", command));
            var right = executor.submit(() -> service.importSource("tenant", "operator", "workspace", "source", command));
            assertThat(left.get(15, java.util.concurrent.TimeUnit.SECONDS)).isEqualTo(right.get(15, java.util.concurrent.TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_source_import", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
    }

    @Test
    void simultaneousFirstUsesInstallOnePlatformPackage() throws Exception {
        sourceProvider();
        var reference = new ManagedExtensionSource.Reference("platform", "extension", "guard", "1");
        var platform = mock(ManagedPlatformPackageSource.class);
        when(platform.id()).thenReturn("platform");
        when(platform.platformPackages()).thenReturn(List.of(
                new ManagedPlatformPackageSource.Entry(reference, manifest.target(), Map.of("TOKEN", "private-value"))));
        when(platform.resolve(any(), any())).thenReturn(new ManagedExtensionSource.Resolved(reference, "private/object", DigestUtils.sha256Hex(bytes)));
        when(platform.open(any(), any())).thenAnswer(call -> new ByteArrayInputStream(bytes));
        service.configureSources(List.of(platform));
        try (var threads = java.util.concurrent.Executors.newFixedThreadPool(4)) {
            var results = threads.invokeAll(java.util.Collections.nCopies(8,
                    (java.util.concurrent.Callable<List<Pin>>) () -> service.platformPins("tenant", "workspace", "request")));
            for (var result : results) {
                assertThat(result.get()).singleElement().satisfies(pin -> {
                    assertThat(pin.packageRevision()).isEqualTo(1);
                    assertThat(pin.settingsRevision()).isEqualTo(1);
                });
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_settings", Integer.class)).isEqualTo(1);
    }

    @Test
    void rejectsProviderReferenceDriftBeforePublishingTheImport() throws Exception {
        var provider = sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        org.mockito.Mockito.doAnswer(call -> new ManagedExtensionSource.Resolved(
                new ManagedExtensionSource.Reference("business", "skill", "hijacked-resource", "1"), "private/object", null))
                .when(provider).resolve(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_source_invalid");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isZero();
    }

    @Test
    void callerDeadlineBoundsPreparationAndPreservesRetryAndSettledReceiptSemantics() throws Exception {
        var provider = sourceProvider();
        var seenSourceDeadline = new AtomicReference<Instant>();
        org.mockito.Mockito.doAnswer(call -> {
            ManagedExtensionSource.Context context = call.getArgument(0);
            seenSourceDeadline.set(context.deadline());
            return new ManagedExtensionSource.Resolved(call.getArgument(1), "private/object", null);
        }).when(provider).resolve(any(), any());
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        var seenHarnessDeadline = new AtomicReference<Instant>();
        var attempts = new AtomicInteger();
        when(harness.preparePackage(anyMap(), any(), any(Instant.class))).thenAnswer(call -> {
            Instant deadline = call.getArgument(2);
            seenHarnessDeadline.set(deadline);
            if (attempts.incrementAndGet() == 1) {
                throw new ManagedAgentException(504, "extension_import_deadline_exceeded",
                        "Extension source import exceeded the caller deadline.");
            }
            return new HarnessConnector.PreparedPackage(
                    Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", DigestUtils.sha256Hex(bytes)),
                    new ByteArrayInputStream(bytes));
        });
        service.configurePreparation(harness);

        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        Instant shortDeadline = Instant.now().plusSeconds(5);
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "bounded-key", command, shortDeadline))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(504);
                    assertThat(error.getCode()).isEqualTo("extension_import_deadline_exceeded");
                });
        assertThat(seenSourceDeadline.get()).isEqualTo(shortDeadline);
        assertThat(seenHarnessDeadline.get()).isEqualTo(shortDeadline);
        var pending = service.lookupSourceImport("tenant", "operator", "workspace", "bounded-key");
        assertThat(pending.state()).isEqualTo("pending");
        assertThat(pending.pin()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isZero();

        Instant retryDeadline = Instant.now().plusSeconds(600);
        Instant beforeRetry = Instant.now();
        var settled = service.importSource("tenant", "operator", "workspace", "bounded-key", command, retryDeadline);
        assertThat(seenSourceDeadline.get()).isBeforeOrEqualTo(beforeRetry.plusSeconds(121));
        assertThat(seenHarnessDeadline.get()).isEqualTo(retryDeadline);
        assertThat(settled.state()).isEqualTo("settled");
        assertThat(settled.pin().packageDigest()).isEqualTo(DigestUtils.sha256Hex(bytes));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);

        clearInvocations(provider, harness);
        var replayed = service.importSource("tenant", "operator", "workspace", "bounded-key", command,
                Instant.now().minusSeconds(5));
        assertThat(replayed).isEqualTo(settled);
        verifyNoInteractions(provider);
        verify(harness, never()).preparePackage(anyMap(), any(), any());
        verify(harness, never()).preparePackage(anyMap(), any());
    }

    @Test
    void twoUncachedPackagesExceedingPageBudgetBoundSecondImportAndSettleOnRetry() throws Exception {
        sourceProvider();
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        when(harness.preparePackage(anyMap(), any(), any(Instant.class))).thenAnswer(call -> {
            Instant deadline = call.getArgument(2);
            long remainingMs = Duration.between(Instant.now(), deadline).toMillis();
            if (remainingMs < 350) {
                if (remainingMs > 0) {
                    Thread.sleep(remainingMs);
                }
                throw new ManagedAgentException(504, "extension_import_deadline_exceeded",
                        "Extension source import exceeded the caller deadline.");
            }
            Thread.sleep(350);
            InputStream source = call.getArgument(1);
            byte[] content = source.readAllBytes();
            return new HarnessConnector.PreparedPackage(
                    Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", DigestUtils.sha256Hex(content)),
                    new ByteArrayInputStream(content));
        });
        service.configurePreparation(harness);

        var firstCommand = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_a", "1"), manifest.target());
        var secondCommand = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_b", "1"), manifest.target());
        Instant pageDeadline = Instant.now().plusMillis(600);

        var first = service.importSource("tenant", "operator", "workspace", "page-pkg-1", firstCommand, pageDeadline);
        assertThat(first.state()).isEqualTo("settled");
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "page-pkg-2", secondCommand, pageDeadline))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(504);
                    assertThat(error.getCode()).isEqualTo("extension_import_deadline_exceeded");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);

        var retried = service.importSource("tenant", "operator", "workspace", "page-pkg-2", secondCommand,
                Instant.now().plusSeconds(5));
        assertThat(retried.state()).isEqualTo("settled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(2);
    }

    @Test
    void callerDeadlineExpiredDuringSourceReadFailsWithDeadlineExceeded() throws Exception {
        var provider = sourceProvider();
        var readEntered = new AtomicBoolean();
        org.mockito.Mockito.doAnswer(call -> {
            ManagedExtensionSource.Context context = call.getArgument(0);
            return new InputStream() {
                private boolean readOnce;

                @Override
                public int read() throws IOException {
                    if (!readOnce) {
                        readOnce = true;
                        readEntered.set(true);
                        long waitMs = Math.max(0L, Duration.between(Instant.now(), context.deadline()).toMillis()) + 20L;
                        try {
                            Thread.sleep(waitMs);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new IOException(interrupted);
                        }
                        return 'a';
                    }
                    return -1;
                }
            };
        }).when(provider).open(any(), any());

        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        service.configurePreparation(harness);
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "slow_skill", "1"), manifest.target());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "slow-source", command,
                Instant.now().plusMillis(300)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(504);
                    assertThat(error.getCode()).isEqualTo("extension_import_deadline_exceeded");
                });
        assertThat(readEntered.get()).isTrue();
        verify(harness, never()).preparePackage(anyMap(), any(), any());
        verify(harness, never()).preparePackage(anyMap(), any());
    }

    private ManagedExtensionSource sourceProvider() throws Exception {
        var provider = mock(ManagedExtensionSource.class);
        when(provider.id()).thenReturn("business");
        when(provider.resolve(any(), any())).thenAnswer(call -> {
            assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            ManagedExtensionSource.Context context = call.getArgument(0);
            assertThat(context.tenantId()).isEqualTo("tenant");
            assertThat(context.workspaceId()).isEqualTo("workspace");
            return new ManagedExtensionSource.Resolved(call.getArgument(1), "private/object", null);
        });
        when(provider.open(any(), any())).thenAnswer(call -> {
            assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            ManagedExtensionSource.Resolved selected = call.getArgument(1);
            return new ByteArrayInputStream(("source-" + selected.reference().revision()).getBytes(StandardCharsets.UTF_8));
        });
        service.configureSources(List.of(provider));
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", DigestUtils.sha256Hex(bytes)), new ByteArrayInputStream(bytes)));
        service.configurePreparation(harness);
        return provider;
    }

    @Test
    void importsWithoutSessionAndLooksUpTheSameDurableReceipt() throws Exception {
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        String digest = DigestUtils.sha256Hex(bytes);
        var skill = new StandaloneSkill("complete:review", "Uploaded Skill", false, 4300);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", digest, "standaloneSkill", skill),
                new ByteArrayInputStream(bytes)));
        service.configurePreparation(harness);
        String metadata = "{\"sourceKind\":\"skill\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},"
                + "\"sourceDigest\":\"" + digest + "\",\"compilerVersion\":1}";
        var imported = service.importPackage("tenant", "operator", "workspace", null, "install", metadata,
                new ByteArrayInputStream(bytes), bytes.length);
        var pin = new Pin(imported.extensionId(), imported.revision(), imported.packageDigest(), null);
        assertThat(repository().standaloneSkill("tenant", "workspace", pin)).isEqualTo(skill);
        assertThat(service.lookup("tenant", "operator", "workspace", "publish", "install")).isEqualTo(imported);
        assertThat(service.importPackage("tenant", "operator", "workspace", null, "install", metadata,
                new ByteArrayInputStream(bytes), bytes.length)).isEqualTo(imported);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();
        assertThat(service.list("tenant", "operator", "workspace").selfService().canPublish()).isTrue();
        assertThat(service.list("tenant", "reader", "workspace").selfService().canPublish()).isFalse();
        assertThatThrownBy(() -> service.lookup("tenant", "reader", "workspace", "publish", "install"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
    }

    @Test
    void namesWhatThePackageCompilerRefused() throws Exception {
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        sourceProvider();
        String digest = DigestUtils.sha256Hex(bytes);
        var saved = service.publish("tenant", "operator", "workspace", null, digest, "refused-inspection", manifest,
                new ByteArrayInputStream(bytes));
        var refusal = refusePreparation(400, "{\"code\":\"managed_package_preparation_failed\","
                + "\"reasons\":[\"manifest.workflows: unsupported\",7,\"plugin.json.channels: unsupported\"]}");
        for (var attempt : List.<ThrowingCallable>of(
                () -> refusal.importSource("tenant", "operator", "workspace", "refused-source", command),
                () -> refusal.preview("tenant", "operator", "workspace", importMetadata(),
                        new ByteArrayInputStream(bytes), bytes.length),
                () -> refusal.importPackage("tenant", "operator", "workspace", null, "refused-import", importMetadata(),
                        new ByteArrayInputStream(bytes), bytes.length),
                () -> refusal.inspection("tenant", "operator", "workspace",
                        new Pin(saved.extensionId(), saved.revision(), digest, null)))) {
            assertThatThrownBy(attempt).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(400);
                assertThat(error.getCode()).isEqualTo("managed_package_preparation_failed");
                assertThat(error.getMessage()).isEqualTo("Managed package preparation was refused.");
                assertThat(error.getDetails()).isEqualTo(Map.of("reasons",
                        List.of("manifest.workflows: unsupported", "plugin.json.channels: unsupported")));
            });
        }
    }

    @Test
    void boundsRefusalReasonsAndToleratesABodyWithoutThem() throws Exception {
        String many = json.writeValueAsString(Map.of("reasons", Collections.nCopies(40, "x".repeat(600))));
        assertThat(refusalDetails(400, many)).isEqualTo(
                Map.of("reasons", Collections.nCopies(32, "x".repeat(512))));
        String emoji = Character.toString(0x1F600);
        assertThat(refusalDetails(400, json.writeValueAsString(Map.of("reasons", List.of("x".repeat(511) + emoji + "x")))))
                .isEqualTo(Map.of("reasons", List.of("x".repeat(511) + emoji)));
        for (String body : new String[] {null, "", "not json", "[]", "{\"reasons\":\"text\"}", "{\"reasons\":[]}"}) {
            assertThat(refusalDetails(400, body)).as(String.valueOf(body)).isEmpty();
        }
        assertThat(refusalDetails(502, "{\"reasons\":[\"private transport details\"]}")).isEmpty();
    }

    private Map<String, Object> refusalDetails(int status, String body) {
        var refusal = refusePreparation(status, body);
        var details = new AtomicReference<Map<String, Object>>();
        assertThatThrownBy(() -> refusal.preview("tenant", "operator", "workspace", importMetadata(),
                new ByteArrayInputStream(bytes), bytes.length))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(status == 400 ? 400 : 503);
                    details.set(error.getDetails());
                });
        return details.get();
    }

    private ManagedExtensionPackageService refusePreparation(int status, String body) {
        var harness = mock(HarnessConnector.class, call -> {
            if (call.getMethod().getName().equals("supportsPackagePreparation")) {
                return true;
            }
            throw new HarnessHttpFailure("private transport details", null, status, body,
                    Map.of("code", "managed_package_preparation_failed"));
        });
        service.configurePreparation(harness);
        return service;
    }

    private String importMetadata() {
        return "{\"sourceKind\":\"skill\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},"
                + "\"sourceDigest\":\"" + DigestUtils.sha256Hex(bytes) + "\",\"compilerVersion\":1}";
    }

    @Test
    void rejectsUntrustedImportMetadataAndDoesNotConsumeDeniedInput() {
        assertThatThrownBy(() -> service.decodeImportMetadata("{\"sourceKind\":null}"))
                .isInstanceOf(ManagedAgentException.class);
        String metadata = "{\"sourceKind\":\"skill\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},"
                + "\"sourceDigest\":\"" + "a".repeat(64) + "\",\"compilerVersion\":1,\"actorKey\":\"forged\"}";
        assertThatThrownBy(() -> service.decodeImportMetadata(metadata)).isInstanceOf(ManagedAgentException.class);
        var input = new ByteArrayInputStream(bytes);
        assertThatThrownBy(() -> service.importPackage("tenant", "reader", "workspace", null, "install", metadata,
                input, bytes.length)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(403));
        assertThat(input.available()).isEqualTo(bytes.length);
    }

    @Test
    void requiresWritePermissionBeforeLookingUpSettingsOrConsultingSource() throws Exception {
        var provider = sourceProvider();
        var imported = service.importSource("tenant", "operator", "workspace", "source",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target()));
        clearInvocations(provider);
        var command = new SettingsCommand(0, Map.of());
        for (String extensionId : List.of(imported.pin().extensionId(), "ext_11111111-1111-4111-8111-111111111111")) {
            assertThatThrownBy(() -> service.saveSettings("tenant", "reader", "workspace", extensionId, "settings", command))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(403);
                        assertThat(error.getCode()).isEqualTo("extension_management_forbidden");
                    });
        }
        verifyNoInteractions(provider);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_settings", Integer.class)).isZero();
    }

    @Test
    void keepsFullArchiveAndEncryptedSettingsAcrossControlPlaneRestart() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var publication = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(publication.state()).isEqualTo("settled");
        var configured = service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "private-value", "REGION", "test")));
        assertThat(configured.revision()).isEqualTo(1);
        assertThat(service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "private-value", "REGION", "test")))).isEqualTo(configured);
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "changed-value", "REGION", "test"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThat(jdbc.queryForObject("SELECT encrypted_values FROM ma_extension_settings", String.class))
                .doesNotContain("private-value");
        service = service();
        var pin = new Pin(publication.extensionId(), 1, digest, 1L);
        try (var restored = service.resolvePin("tenant", "workspace", pin)) {
            assertThat(Files.readAllBytes(restored.archive())).isEqualTo(bytes);
            assertThat(restored.settings()).containsEntry("API_KEY", "private-value");
            assertThat(restored.toString()).doesNotContain("private-value");
        }
        assertThat(json.writeValueAsString(service.settings("tenant", "reader", "workspace", publication.extensionId())))
                .contains("API_KEY").doesNotContain("private-value");
        assertThat(service.list("tenant", "reader", "workspace").extensions()).hasSize(1);
    }

    @Test
    void distinguishesUnavailableEncryptionFromMissingSettingsAfterRestart() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var publication = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        var command = new SettingsCommand(0, Map.of("API_KEY", "private-value"));
        service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings", command);
        beans.destroySingleton("secrets");
        service = service();
        var pin = new Pin(publication.extensionId(), 1, digest, 1L);
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", pin))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_settings_unavailable");
                });
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace",
                publication.extensionId(), "settings", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_settings_unavailable");
                });
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace",
                new Pin(publication.extensionId(), 1, digest, 2L)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("extension_package_not_found");
                });
        try (var restored = service.resolvePin("tenant", "workspace", new Pin(publication.extensionId(), 1, digest, null))) {
            assertThat(restored.settings()).isEmpty();
        }
    }

    @Test
    void reservesOneStableIdentityAndRevisionAndResumesInterruptedUpload() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        InputStream interrupted = new InputStream() {
            @Override public int read() throws IOException { throw new IOException("interrupted"); }
        };
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, interrupted)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_package_unavailable");
                });
        assertThat(jdbc.queryForObject("SELECT state FROM ma_extension_operation", String.class)).isEqualTo("pending");
        assertThat(service.list("tenant", "reader", "workspace").extensions()).isEmpty();
        var resumed = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(resumed.revision()).isEqualTo(1);
        assertThat(service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, InputStream.nullInputStream())).isEqualTo(resumed);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, "a".repeat(64),
                "create", manifest, new ByteArrayInputStream(bytes))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
    }

    @Test
    void requiresDeploymentPermissionInAdditionToOperatorAndDoesNotConsumeDeniedUpload() {
        var stream = new ByteArrayInputStream(bytes);
        assertThatThrownBy(() -> service.publish("tenant", "reader", "workspace", null, DigestUtils.sha256Hex(bytes),
                "create", manifest, stream)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("extension_management_forbidden"));
        assertThat(stream.available()).isEqualTo(bytes.length);
        properties.getExtensions().setAllowedActors(List.of());
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, DigestUtils.sha256Hex(bytes),
                "create", manifest, stream)).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_operation", Integer.class)).isZero();
        assertThatThrownBy(() -> service.list("other-tenant", "operator", "workspace")).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void rejectsSettingsRevisionConflictsCrossScopePinsAndArchiveDrift() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var published = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        service.saveSettings("tenant", "operator", "workspace", published.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "secret")));
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", published.extensionId(), "stale",
                new SettingsCommand(0, Map.of("API_KEY", "next"))))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("extension_settings_revision_conflict"));
        var pin = new Pin(published.extensionId(), 1, digest, 1L);
        assertThatThrownBy(() -> service.resolvePin("other-tenant", "workspace", pin)).isInstanceOf(ManagedAgentException.class);
        var restored = service.resolvePin("tenant", "workspace", pin);
        restored.close();
        Files.writeString(directory.resolve(com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("tenant", "workspace"))
                .resolve(digest + ".tar.gz"), "changed archive");
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", pin)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("extension_package_unavailable"));
    }

    @Test
    void resolvePinMetadataBatchFetchesExactRevisionsAndSettings() throws Exception {
        String digestA1 = DigestUtils.sha256Hex(bytes);
        byte[] bytesA2 = "archive-a-v2".getBytes(StandardCharsets.UTF_8);
        String digestA2 = DigestUtils.sha256Hex(bytesA2);
        byte[] bytesB = "archive-b-v1".getBytes(StandardCharsets.UTF_8);
        String digestB = DigestUtils.sha256Hex(bytesB);

        var firstA = service.publish("tenant", "operator", "workspace", null, digestA1,
                "a-1", manifest, new ByteArrayInputStream(bytes));
        service.publish("tenant", "operator", "workspace", firstA.extensionId(), digestA2,
                "a-2", new Manifest(1, 1, manifest.name(), "2.0.0", manifest.target(), manifest.components()),
                new ByteArrayInputStream(bytesA2));
        var firstB = service.publish("tenant", "operator", "workspace", null, digestB,
                "b-1", new Manifest(1, 1, "Other", "1.0.0", manifest.target(), manifest.components()),
                new ByteArrayInputStream(bytesB));

        service.saveSettings("tenant", "operator", "workspace", firstA.extensionId(), "a-s1",
                new SettingsCommand(0, Map.of("KEY", "v1")));
        service.saveSettings("tenant", "operator", "workspace", firstA.extensionId(), "a-s2",
                new SettingsCommand(1, Map.of("KEY", "v2")));
        service.saveSettings("tenant", "operator", "workspace", firstB.extensionId(), "b-s1",
                new SettingsCommand(0, Map.of("TOKEN", "t1")));

        var pinA = new Pin(firstA.extensionId(), 1, digestA1, 1L);
        var pinB = new Pin(firstB.extensionId(), 1, digestB, 1L);
        var resolved = service.resolvePinMetadataBatch("tenant", "workspace", List.of(pinA, pinB));
        assertThat(resolved).containsOnlyKeys(firstA.extensionId(), firstB.extensionId());
        assertThat(resolved.get(firstA.extensionId()).descriptor().manifest().version()).isEqualTo("1.0.0");
        assertThat(resolved.get(firstA.extensionId()).settings()).containsExactlyEntriesOf(Map.of("KEY", "v1"));
        assertThat(resolved.get(firstB.extensionId()).descriptor().manifest().name()).isEqualTo("Other");
        assertThat(resolved.get(firstB.extensionId()).settings()).containsExactlyEntriesOf(Map.of("TOKEN", "t1"));

        var missingPin = new Pin(firstA.extensionId(), 99, digestA1, null);
        assertThatThrownBy(() -> service.resolvePinMetadataBatch("tenant", "workspace", List.of(pinB, missingPin)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
    }

    @Test
    void sessionDefaultDedupDoesNotCacheUnverifiedBytesIntoCompiledSourceCache() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var ref = new ManagedExtensionSource.Reference("business", "skill", "skill_dedup", "1");
        var skill = new StandaloneSkill("complete:dedup", "Dedup Skill", false, 128);
        var provider = mock(ManagedSkillCatalogSource.class);
        when(provider.id()).thenReturn("business");
        when(provider.resolve(any(), any())).thenAnswer(call ->
                new ManagedExtensionSource.Resolved(call.getArgument(1), "archive-dedup", digest));
        when(provider.open(any(), any())).thenAnswer(call -> new ByteArrayInputStream(bytes));
        when(provider.catalog(any())).thenReturn(List.of(
                new ManagedSkillCatalogSource.Entry(ref, manifest.target(), "Dedup Skill", "desc", true)));
        var initialHarness = mock(HarnessConnector.class);
        when(initialHarness.supportsPackagePreparation()).thenReturn(true);
        when(initialHarness.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", digest, "standaloneSkill", skill),
                new ByteArrayInputStream(bytes)));
        service.configureSources(List.of(provider));
        service.configurePreparation(initialHarness);
        service.importSource("tenant", "operator", "workspace", "seed-source", new SourceImport(ref, manifest.target()));

        service = service();
        service.configureSources(List.of(provider));
        var prepareCalls = new AtomicInteger();
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(call -> {
            byte[] payload = prepareCalls.incrementAndGet() == 1
                    ? "tampered-archive-bytes".getBytes(StandardCharsets.UTF_8) : bytes;
            return new HarnessConnector.PreparedPackage(
                    Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", digest, "standaloneSkill", skill),
                    new ByteArrayInputStream(payload));
        });
        service.configurePreparation(harness);

        var deduped = service.defaultSkillPins("tenant", "operator", "workspace", "req-1");
        assertThat(deduped).hasSize(1);
        assertThat(prepareCalls.get()).isEqualTo(1);

        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'workspace-2', 1, 'storage-2', 'Workspace 2', 'config', 'policy', 'ACTIVE')");
        when(workspaces.accessOf("tenant", "operator", "workspace-2")).thenReturn(WorkspaceAccess.OPERATOR);

        var secondWorkspacePins = service.defaultSkillPins("tenant", "operator", "workspace-2", "req-2");
        assertThat(secondWorkspacePins).hasSize(1);
        assertThat(prepareCalls.get()).isEqualTo(2);
        try (var restored = service.resolvePin("tenant", "workspace-2", secondWorkspacePins.getFirst())) {
            assertThat(Files.readAllBytes(restored.archive())).isEqualTo(bytes);
        }
    }

    private Pin insertPackage(String tenant, String workspace, String id, long revision, String state, boolean listed) throws Exception {
        String digest = DigestUtils.sha256Hex(ManagedSchemaKeys.key(tenant, workspace, id, Long.toString(revision)));
        var version = new Manifest(1, 1, manifest.name(), Long.toString(revision), manifest.target(), manifest.components());
        jdbc.update("INSERT INTO ma_extension_package (tenant_id, workspace_id, extension_id, package_revision,"
                        + " package_digest, manifest_json, byte_length, state, is_catalog_listed, gmt_create) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)", tenant, workspace,
                id, revision, digest, json.writeValueAsString(version), bytes.length, state, listed);
        return new Pin(id, revision, digest, null);
    }

    private ManagedExtensionPackageService service() {
        return new ManagedExtensionPackageService(repository(), workspaces, properties, archives, json);
    }

    private JdbcExtensionPackageRepository repository() {
        return new JdbcExtensionPackageRepository(jdbc, manager, json, beans.getBeanProvider(SecretProtector.class));
    }
}
