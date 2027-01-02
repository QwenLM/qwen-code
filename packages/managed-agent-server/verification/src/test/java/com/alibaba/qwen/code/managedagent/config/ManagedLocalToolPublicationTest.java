package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class ManagedLocalToolPublicationTest {
    @Test
    void unsupportedHardLinksFailWithoutPublishingOrLeavingStagingFiles(@TempDir Path temp) throws Exception {
        try (var zip = FileSystems.newFileSystem(temp.resolve("objects.zip"), Map.of("create", "true"))) {
            Path root = Files.createDirectory(zip.getPath("/objects"));
            // Hard links are required for atomic publication, so an unsupported
            // filesystem fails fast at startup rather than per Shell command.
            assertThatThrownBy(() -> new ManagedLocalToolPublicationObjectStore(root))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("hard links")
                    .hasCauseInstanceOf(UnsupportedOperationException.class);
            try (var files = Files.list(root)) {
                assertThat(files).isEmpty();
            }
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void hardLinkProbeIoFailureReportsDirectoryProbeRatherThanUnsupportedFilesystem(@TempDir Path root) throws Exception {
        java.io.IOException ioCause = new java.io.IOException("simulated ENOSPC");
        assertThatThrownBy(() -> new ManagedLocalToolPublicationObjectStore(root, (link, probe) -> {
            throw ioCause;
        }))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("probe failed")
                .hasMessageContaining("permissions and disk space")
                .hasMessageNotContaining("does not support hard links")
                .hasCause(ioCause);
        assertThatThrownBy(() -> new ManagedLocalToolPublicationObjectStore(root, (link, probe) -> {
            throw new UnsupportedOperationException("hard links unsupported");
        }))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("does not support hard links")
                .hasCauseInstanceOf(UnsupportedOperationException.class);
        try (var files = Files.list(root)) {
            assertThat(files).isEmpty();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void deletionGraceRejectsNullAndNegativeBeforeTouchingStagingFiles(@TempDir Path root) throws Exception {
        var store = new ManagedLocalToolPublicationObjectStore(root);
        Path fresh = Files.createFile(root.resolve(".tmp-" + UUID.randomUUID()));
        assertThatThrownBy(() -> store.removeStaleStagingFiles(null))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("nonnegative");
        assertThatThrownBy(() -> store.removeStaleStagingFiles(Duration.ofSeconds(-1)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("nonnegative");
        assertThat(fresh).exists();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void interruptedWriteNeverExposesTheFinalKey(@TempDir Path root) throws Exception {
        var store = new ManagedLocalToolPublicationObjectStore(root);
        try {
            Thread.currentThread().interrupt();
            assertThatThrownBy(() -> store.putIfAbsent("interrupted", new byte[4096]))
                    .isInstanceOf(ToolPublicationStorageException.class);
        } finally {
            Thread.interrupted();
        }
        try (var files = Files.list(root)) {
            assertThat(files).isEmpty();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void startupOnlyRemovesExpiredRegularStagingFiles(@TempDir Path temp) throws Exception {
        Path directory = temp.toRealPath().resolve("managed-local");
        Files.createDirectory(directory, PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------")));
        Path root = Files.createDirectory(directory.resolve("tool-publications"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        Path stale = Files.writeString(root.resolve(".tmp-" + UUID.randomUUID()), "committed");
        Path published = Files.createLink(root.resolve(DigestUtils.sha256Hex("key") + ".bin"), stale);
        Path fresh = Files.createFile(root.resolve(".tmp-" + UUID.randomUUID()));
        Path unrelated = Files.createFile(root.resolve(".tmp-other"));
        Path link = Files.createSymbolicLink(root.resolve(".tmp-" + UUID.randomUUID()), published);
        var old = FileTime.from(Instant.now().minus(Duration.ofHours(2)));
        Files.setLastModifiedTime(stale, old);
        Files.setLastModifiedTime(unrelated, old);
        var properties = managed(directory);
        properties.getToolPublication().setDeletionGrace(Duration.ofHours(1));
        new ManagedLocalConfiguration().managedLocalToolPublicationObjectStore(
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", directory.toString()),
                properties);
        assertThat(stale).doesNotExist();
        assertThat(published).hasContent("committed");
        assertThat(fresh).exists();
        assertThat(unrelated).exists();
        assertThat(link).isSymbolicLink();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void localObjectStoreSupportsImmutableCreateRangeReadGuardSymlinkRejectAndDelete(@TempDir Path temp)
            throws Exception {
        Path root = temp.toRealPath().resolve("tool-publications");
        Files.createDirectory(root, PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------")));
        var store = new ManagedLocalToolPublicationObjectStore(root);

        String key = "sessions/s-1/pub-1/stdout/chunk-0";
        byte[] first = "hello world".getBytes(StandardCharsets.UTF_8);
        byte[] second = "overwrite attempt".getBytes(StandardCharsets.UTF_8);
        store.putIfAbsent(key, first);
        store.putIfAbsent(key, second);

        Path storedObject = root.resolve(DigestUtils.sha256Hex(key) + ".bin");
        assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(storedObject)))
                .isEqualTo("rw-------");
        assertThat(store.objectSize(key)).isEqualTo(first.length);
        try (var stream = store.open(key)) {
            assertThat(stream.readAllBytes()).isEqualTo(first);
        }

        var invalidGuardCalled = new AtomicBoolean(false);
        assertThatThrownBy(() -> store.open("", () -> invalidGuardCalled.set(true)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(invalidGuardCalled.get()).isFalse();

        var guarded = new AtomicBoolean(false);
        try (var range = store.openRange(key, 6, 5, () -> guarded.set(true))) {
            assertThat(guarded.get()).isTrue();
            assertThat(range.readAllBytes()).isEqualTo("world".getBytes(StandardCharsets.UTF_8));
        }

        RuntimeException expired = new IllegalStateException("lease expired");
        assertThatThrownBy(() -> store.open(key, () -> { throw expired; }))
                .isSameAs(expired);
        assertThatThrownBy(() -> store.openRange(key, 0, 5, () -> { throw expired; }))
                .isSameAs(expired);
        String missingKey = "sessions/s-1/pub-1/stdout/missing";
        assertThatThrownBy(() -> store.open(missingKey, () -> { throw expired; }))
                .isSameAs(expired);
        assertThatThrownBy(() -> store.openRange(missingKey, 0, 5, () -> { throw expired; }))
                .isSameAs(expired);

        assertThatThrownBy(() -> store.openRange(key, 100, 1, () -> {}))
                .isInstanceOf(ToolPublicationStorageException.class);
        assertThatThrownBy(() -> store.putIfAbsent("", first))
                .isInstanceOf(IllegalArgumentException.class);

        // Symlinked object path must be rejected in objectSize, open, and openRange.
        String symlinkKey = "sessions/s-1/pub-1/stdout/symlink";
        Path outside = temp.toRealPath().resolve("outside.txt");
        Files.writeString(outside, "secret");
        Files.createSymbolicLink(root.resolve(DigestUtils.sha256Hex(symlinkKey) + ".bin"), outside);
        assertThatThrownBy(() -> store.objectSize(symlinkKey))
                .isInstanceOf(ToolPublicationStorageException.class);
        assertThatThrownBy(() -> store.open(symlinkKey))
                .isInstanceOf(ToolPublicationStorageException.class);
        assertThatThrownBy(() -> store.openRange(symlinkKey, 0, 4, () -> {}))
                .isInstanceOf(ToolPublicationStorageException.class);

        store.deleteIfPresent(key);
        store.deleteIfPresent(key);
        assertThatThrownBy(() -> store.objectSize(key))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND));
        assertThatThrownBy(() -> store.open(key))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND));
        assertThatThrownBy(() -> store.openRange(key, 0, 0, () -> {}))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND));
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void localConfigurationRegistersLocalObjectStoreAndRequiresLoopbackUrl(@TempDir Path temp) throws Exception {
        Path directory = temp.toRealPath().resolve("managed-local");
        Files.createDirectory(directory, PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------")));

        var properties = managed(directory);
        properties.getToolPublication().setEnabled(true);
        properties.getObjectStorage().setEnabled(false);
        properties.getToolPublication().setServiceBaseUrl("http://127.0.0.1:4181");

        try (var dataSource = new ManagedLocalConfiguration().managedLocalDataSource(
                dataSourceProperties(directory), server(), properties,
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", directory.toString()))) {
            assertThat(dataSource).isNotNull();
            assertThat(Files.isDirectory(directory.resolve("tool-publications"))).isTrue();
        }

        var nonLoopback = managed(directory);
        nonLoopback.getToolPublication().setEnabled(true);
        nonLoopback.getObjectStorage().setEnabled(false);
        nonLoopback.getToolPublication().setServiceBaseUrl("http://10.0.0.2:4181");
        assertThatThrownBy(() -> new ManagedLocalConfiguration().managedLocalDataSource(
                dataSourceProperties(directory), server(), nonLoopback,
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", directory.toString())))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("loopback");

        var ossEnabled = managed(directory);
        ossEnabled.getToolPublication().setEnabled(true);
        ossEnabled.getObjectStorage().setEnabled(true);
        ossEnabled.getToolPublication().setServiceBaseUrl("http://127.0.0.1:4181");
        assertThatThrownBy(() -> new ManagedLocalConfiguration().managedLocalDataSource(
                dataSourceProperties(directory), server(), ossEnabled,
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", directory.toString())))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("OSS object storage");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void springContextWiresToolPublicationWithLocalStoreAndBacksOffOssAutoConfig(@TempDir Path temp)
            throws Exception {
        Path directory = temp.toRealPath().resolve("ctx-local");
        var ownerOnly = PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------"));
        Files.createDirectory(directory, ownerOnly);
        Files.createDirectory(directory.resolve("runtime"), ownerOnly);
        Files.createDirectory(directory.resolve("legacy"), ownerOnly);
        Files.createDirectory(directory.resolve("workspaces"), ownerOnly);

        var runner = new ApplicationContextRunner()
                .withUserConfiguration(BeanRegistrationConfig.class)
                .withPropertyValues(
                        "spring.profiles.active=managed-local",
                        "server.address=127.0.0.1",
                        "spring.datasource.url=" + ManagedLocalConfiguration.jdbcUrl(directory),
                        "spring.datasource.username=qwen",
                        "spring.datasource.password=",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + directory,
                        "qwen.managed-agent.auth.mode=signed",
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.session-store.base-url=http://127.0.0.1:8080",
                        "qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.workspace-files-enabled=true",
                        "qwen.managed-agent.harness.approval-mode=default",
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "qwen.managed-agent.runtime-broker.state-directory=" + directory.resolve("runtime"),
                        "qwen.managed-agent.runtime-broker.workspace-cwd=" + directory.resolve("legacy"),
                        "qwen.managed-agent.runtime-broker.workspace-creation-root=" + directory.resolve("workspaces"),
                        "qwen.managed-agent.runtime-broker.external-workspace-companion-enabled=true",
                        "qwen.managed-agent.runtime-broker.external-provider-url=http://127.0.0.1:8781",
                        "qwen.managed-agent.runtime-broker.external-provider-token=provider-token-1234567890",
                        "qwen.managed-agent.object-storage.enabled=false");

        runner.withPropertyValues("qwen.managed-agent.tool-publication.enabled=false")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).doesNotHaveBean(ToolPublicationObjectStore.class);
                    assertThat(context).doesNotHaveBean(ToolPublicationStore.class);
                });

        runner.withPropertyValues(
                        "qwen.managed-agent.tool-publication.enabled=true",
                        "qwen.managed-agent.tool-publication.gc-enabled=true",
                        "qwen.managed-agent.tool-publication.service-base-url=http://127.0.0.1:8080",
                        "qwen.managed-agent.tool-publication.execution-bytes=16777216",
                        "qwen.managed-agent.tool-publication.session-bytes=67108864",
                        "qwen.managed-agent.tool-publication.tenant-bytes=268435456",
                        "qwen.managed-agent.tool-publication.active-captures=8",
                        "qwen.managed-agent.tool-publication.entry-concurrency=2",
                        "qwen.managed-agent.tool-publication.operation-timeout=60s",
                        "qwen.managed-agent.tool-publication.claim-timeout=30s",
                        "qwen.managed-agent.tool-publication.verification-bytes-per-second=1048576",
                        "qwen.managed-agent.tool-publication.max-verification-timeout=120s",
                        "qwen.managed-agent.harness.external-workspace-shell-enabled=true")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).hasSingleBean(ToolPublicationObjectStore.class);
                    assertThat(context.getBean(ToolPublicationObjectStore.class))
                            .isInstanceOf(ManagedLocalToolPublicationObjectStore.class);
                    assertThat(context).hasSingleBean(ToolPublicationStore.class);
                    assertThat(context).hasSingleBean(ToolPublicationDataStore.class);
                    assertThat(context).hasSingleBean(ToolPublicationCollector.class);
                    assertThat(context).doesNotHaveBean("toolPublicationOss");
                    var props = context.getBean(ManagedAgentProperties.class);
                    assertThat(props.isExternalWorkspaceShellConfigured()).isTrue();
                    assertThat(props.getToolPublication().isGcEnabled()).isTrue();
                });

        runner.withPropertyValues(
                        "qwen.managed-agent.tool-publication.enabled=true",
                        "qwen.managed-agent.tool-publication.gc-enabled=true",
                        "qwen.managed-agent.tool-publication.service-base-url=http://127.0.0.1:8080",
                        "qwen.managed-agent.tool-publication.execution-bytes=16777216",
                        "qwen.managed-agent.tool-publication.session-bytes=67108864",
                        "qwen.managed-agent.tool-publication.tenant-bytes=268435456",
                        "qwen.managed-agent.tool-publication.active-captures=8",
                        "qwen.managed-agent.tool-publication.entry-concurrency=2",
                        "qwen.managed-agent.tool-publication.operation-timeout=60s",
                        "qwen.managed-agent.tool-publication.claim-timeout=30s",
                        "qwen.managed-agent.tool-publication.verification-bytes-per-second=1048576",
                        "qwen.managed-agent.tool-publication.max-verification-timeout=120s",
                        "qwen.managed-agent.harness.external-workspace-shell-enabled=true",
                        "qwen.managed-agent.harness.approval-mode=yolo")
                .run(context -> assertThat(context).hasFailed());
    }

    private static DataSourceProperties dataSourceProperties(Path directory) {
        var source = new DataSourceProperties();
        source.setUrl(ManagedLocalConfiguration.jdbcUrl(directory));
        source.setUsername("qwen");
        source.setPassword("");
        return source;
    }

    private static ServerProperties server() throws Exception {
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        return server;
    }

    private static ManagedAgentProperties managed(Path directory) {
        var properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        var broker = properties.getRuntimeBroker();
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setStateDirectory(directory.resolve("runtime").toString());
        broker.setWorkspaceCwd(directory.resolve("legacy").toString());
        broker.setWorkspaceCreationRoot(directory.resolve("workspaces").toString());
        return properties;
    }

    @TestConfiguration(proxyBeanMethods = false)
    @EnableConfigurationProperties({ServerProperties.class, DataSourceProperties.class, ManagedAgentProperties.class})
    @Import({
        ManagedLocalConfiguration.class,
        ToolPublicationConfiguration.class,
        AliyunToolPublicationStorageAutoConfiguration.class
    })
    static class BeanRegistrationConfig {
        @Bean(name = "managedJdbcTemplate")
        JdbcTemplate managedJdbcTemplate(DataSource dataSource) {
            return new JdbcTemplate(dataSource);
        }

        @Bean(name = "managedAgentTransactionManager")
        PlatformTransactionManager managedAgentTransactionManager(DataSource dataSource) {
            return new DataSourceTransactionManager(dataSource);
        }

        @Bean
        JdbcManagedSessionStore sessions() {
            return mock(JdbcManagedSessionStore.class);
        }

        @Bean
        ToolExecutionRepository executions() {
            return mock(ToolExecutionRepository.class);
        }

        @Bean
        RuntimeBindingRepository bindings() {
            return mock(RuntimeBindingRepository.class);
        }

        @Bean
        ThreadPoolTaskSchedulerBuilder schedulerBuilder() {
            return new ThreadPoolTaskSchedulerBuilder();
        }
    }
}
