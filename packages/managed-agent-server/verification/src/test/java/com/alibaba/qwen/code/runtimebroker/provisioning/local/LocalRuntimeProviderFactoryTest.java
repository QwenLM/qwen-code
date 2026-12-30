package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LocalRuntimeProviderFactoryTest {
    @TempDir
    Path temporary;

    @Test
    void validatesConfigurationWithoutReadingLocalFilesOrHostIdentity() {
        var settings = settings();
        var factory = new LocalRuntimeProviderFactory();
        assertThat(settings.getRuntimeBroker().isDurableLocalProcess()).isTrue();
        assertThat(settings.getRuntimeBroker().isTrustedLocalRebootRecovery()).isTrue();
        assertThat(settings.getRuntimeBroker().getLocalWarmPoolSize()).isZero();
        factory.validate(settings);
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    @Test
    void validatesPhysicalPoolIdleLimitBeforeOpeningLocalState() {
        var factory = new LocalRuntimeProviderFactory();
        var settings = settings();
        var broker = settings.getRuntimeBroker();
        broker.setPhysicalWorkerPoolEnabled(true);
        String key = "physical-worker-pool-max-idle";
        for (String invalid : List.of("-1", "", "1.5", "2147483648")) {
            broker.setProviderOptions(Map.of(key, invalid));
            assertThatThrownBy(() -> factory.validate(settings))
                    .isInstanceOf(IllegalStateException.class).hasMessageContaining(key);
        }
        for (String valid : List.of("0", "1", "2147483647")) {
            broker.setProviderOptions(Map.of(key, valid));
            factory.validate(settings);
        }
        broker.setPhysicalWorkerPoolEnabled(false);
        for (String ignored : List.of("-1", "invalid")) {
            broker.setProviderOptions(Map.of(key, ignored));
            factory.validate(settings);
        }
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    @Test
    void validatesLocalWarmPoolSizeBounds() {
        var factory = new LocalRuntimeProviderFactory();
        for (int invalid : List.of(-1, LocalWarmWorkerPool.MAX_POOL_SIZE + 1)) {
            var settings = settings();
            settings.getRuntimeBroker().setLocalWarmPoolSize(invalid);
            assertThatThrownBy(() -> factory.validate(settings))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("local-warm-pool-size");
        }
        var valid = settings();
        valid.getRuntimeBroker().setDurableLocalProcess(false);
        valid.getRuntimeBroker().setLocalWarmPoolSize(2);
        factory.validate(valid);
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    @Test
    void createReusesConfigurationValidationBeforeOpeningLocalState() {
        var settings = settings();
        settings.getRuntimeBroker().setWorkerEntry("");
        assertThatThrownBy(() -> new LocalRuntimeProviderFactory().create(settings, null, RuntimeProviderDependencies.NONE))
                .isInstanceOf(IllegalStateException.class).hasMessage("Runtime worker entry is required");
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    @Test
    void rejectsRelativeExtensionCacheBeforeOpeningLocalState() {
        var settings = settings();
        settings.getManagedExtensions().setEnabled(true);
        settings.getManagedExtensions().setCacheDirectory("relative-cache");
        assertThatThrownBy(() -> new LocalRuntimeProviderFactory().validate(settings))
                .isInstanceOf(IllegalArgumentException.class).hasMessage("Extension cache must be absolute");
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    @Test
    void preflightTreatsABlankWorkspaceCwdAsUnconfigured() throws IOException {
        Path stateUnderCwd = Path.of("").toRealPath().resolve("qwen-preflight-absent-state");
        for (String blank : List.of("", "   ")) {
            var settings = settings();
            settings.getRuntimeBroker().setWorkspaceCwd(blank);
            // `Path.of("")` is this process's working directory and whitespace
            // is not a configured path; neither may read as a Workspace root.
            settings.getRuntimeBroker().setStateDirectory(stateUnderCwd.toString());
            assertThat(new LocalRuntimeProviderFactory().preflight(settings))
                    .filteredOn(check -> check.name().equals("broker-state"))
                    .singleElement()
                    .satisfies(check -> {
                        assertThat(check.status())
                                .isEqualTo(RuntimeProviderFactory.Status.WARN);
                        assertThat(String.valueOf(check.remediation()))
                                .doesNotContain("outside every configured Workspace");
                        assertThat(String.valueOf(check.detail()))
                                .doesNotContain("Workspace root");
                    });
        }
    }

    @Test
    void gitRequiresItsOwnCgroupRoot() throws IOException {
        Path root = temporary.toRealPath();
        Path runtime = Files.createDirectory(root.resolve("runtime"));
        Path git = Files.createDirectory(root.resolve("git"));
        Path child = Files.createDirectory(runtime.resolve("child"));
        var brokerOnly = Map.of("cgroup-root", runtime.toString());
        assertThatThrownBy(() -> LocalRuntimeProviderFactory.gitCgroupRoot(brokerOnly))
                .isInstanceOf(IOException.class).hasMessageContaining("git-cgroup-root");
        for (Path shared : List.of(runtime, root, child, runtime.resolve("../git"))) {
            var options = Map.of("cgroup-root", runtime.toString(), "git-cgroup-root", shared.toString());
            assertThatThrownBy(() -> LocalRuntimeProviderFactory.gitCgroupRoot(options))
                    .isInstanceOf(IOException.class).hasMessageContaining("canonical and separate");
        }
        assertThat(LocalRuntimeProviderFactory.gitCgroupRoot(Map.of(
                "cgroup-root", runtime.toString(), "git-cgroup-root", git.toString()))).isEqualTo(git);
    }

    @Test
    void gitIsolationRequiresPrivateRootAndExcludesSharedFeatures() throws Exception {
        var factory = new LocalRuntimeProviderFactory();
        Path root = temporary.toRealPath();
        if (!"Linux".equals(System.getProperty("os.name"))) {
            var nonLinux = gitSettings(root);
            assertThatThrownBy(() -> factory.requireGitIsolation(nonLinux))
                    .isInstanceOf(IllegalStateException.class);
            assertThatThrownBy(() -> factory.createGitSupervisor(nonLinux))
                    .isInstanceOf(IllegalStateException.class);
            return;
        }
        var valid = gitSettings(root);
        assertThat(factory.requireGitIsolation(valid)).isEqualTo(root.resolve("git"));
        for (int mutation = 0; mutation < 7; mutation++) {
            var invalid = gitSettings(root);
            var broker = invalid.getRuntimeBroker();
            switch (mutation) {
                case 0 -> broker.setEnabled(false);
                case 1 -> invalid.getHarness().setWorkspaceFilesEnabled(false);
                case 2 -> broker.setWorkspaceCreationRoot("");
                case 3 -> broker.setPhysicalWorkerPoolEnabled(true);
                case 4 -> broker.setExternalWorkspaceCompanionEnabled(true);
                case 5 -> broker.setLocalDirectoryImportEnabled(true);
                case 6 -> broker.getSsh().setEnabled(true);
            }
            assertThatThrownBy(() -> factory.requireGitIsolation(invalid))
                    .isInstanceOf(IOException.class)
                    .hasMessageContaining("exclusive private local");
        }
    }

    private ManagedAgentProperties gitSettings(Path root) throws Exception {
        Path creation = root.resolve("creation");
        if ("Linux".equals(System.getProperty("os.name"))) {
            Files.createDirectories(creation, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
            Files.setPosixFilePermissions(creation, PosixFilePermissions.fromString("rwx------"));
        }
        var settings = settings();
        var broker = settings.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setWorkspaceCreationRoot(creation.toString());
        broker.setProviderOptions(Map.of("private-rootfs", root.resolve("image").toString(),
                "cgroup-root", Files.createDirectories(root.resolve("runtime")).toString(),
                "git-cgroup-root", Files.createDirectories(root.resolve("git")).toString()));
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getHarness().setWorkspaceChildAgentsEnabled(false);
        return settings;
    }

    private ManagedAgentProperties settings() {
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        Path absent = temporary.resolve("not-created");
        broker.setStateDirectory(absent.resolve("state").toString());
        broker.setNodeExecutable(absent.resolve("node").toString());
        broker.setWorkerEntry(absent.resolve("cli.js").toString());
        return settings;
    }
}
