package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.adapters.extensions.FilePlatformPackageSource;
import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.PlatformPackageAutoConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class FilePlatformPackageSourceTest {
    @TempDir private Path directory;

    @Test
    void readsPackagesAndSettingsRelativeToTheList() throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        Files.writeString(Files.createDirectory(directory.resolve("secrets")).resolve("guard.json"), "{\"TOKEN\":\"private-value\"}");
        var source = source("""
                {"packages":[
                  {"id":"guard","revision":"3","archive":"guard.tar.gz","target":{"platform":"linux","arch":"any"},"settings":"secrets/guard.json"},
                  {"id":"docs","revision":"1","archive":"guard.tar.gz","target":{"platform":"linux","arch":"x64"}}
                ]}""");
        var guard = new ManagedExtensionSource.Reference("platform-packages", "extension", "guard", "3");
        assertThat(source.platformPackages()).containsExactly(
                new ManagedPlatformPackageSource.Entry(guard, new Target("linux", "any"), Map.of("TOKEN", "private-value")),
                new ManagedPlatformPackageSource.Entry(new ManagedExtensionSource.Reference("platform-packages", "extension", "docs", "1"),
                        new Target("linux", "x64"), Map.of()));
        assertThat(source.platformPackages().toString()).doesNotContain("private-value");
        var resolved = source.resolve(null, guard);
        assertThat(resolved.expectedDigest()).isEqualTo(DigestUtils.sha256Hex("guard bytes"));
        try (var archive = source.open(null, resolved)) {
            assertThat(archive.readAllBytes()).asString().isEqualTo("guard bytes");
        }
        assertThatThrownBy(() -> source.resolve(null, new ManagedExtensionSource.Reference("platform-packages", "extension", "guard", "2")))
                .isInstanceOfSatisfying(ManagedExtensionSource.Failure.class,
                        error -> assertThat(error.reason()).isEqualTo(ManagedExtensionSource.Failure.Reason.NOT_FOUND));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "not JSON", "{}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"missing.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"latest\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},\"setting\":\"typo.json\"}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}},{\"id\":\"guard\",\"revision\":\"4\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"guard.tar.gz\"}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"windows\",\"arch\":\"any\"}}]}",
        "{\"packages\":[{\"id\":\"guard\",\"revision\":\"3\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"amd64\"}}]}",
    })
    void refusesToStartWithAnInvalidList(String content) throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        assertThatThrownBy(() -> source(content)).isInstanceOf(IllegalStateException.class)
                .hasMessage("Invalid platform package list " + directory.resolve("packages.json"));
    }

    @Test
    void aSettingsFileThatIsNotJsonIsNotQuotedInTheError() throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        Files.writeString(directory.resolve("guard.json"), "privatevalue");
        assertThatThrownBy(() -> source("""
                {"packages":[{"id":"guard","revision":"3","archive":"guard.tar.gz",
                  "target":{"platform":"linux","arch":"any"},"settings":"guard.json"}]}"""))
                .hasRootCauseMessage(directory.resolve("guard.json") + " must be a JSON object of strings")
                .hasStackTraceContaining("Invalid platform package list")
                .satisfies(error -> assertThat(org.apache.commons.lang3.exception.ExceptionUtils.getStackTrace(error))
                        .doesNotContain("privatevalue"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"null", "{\"1BAD\":\"privatevalue\"}", "{\"TOKEN\":null}", "too many", "too large"})
    void settingsThatCouldNotBeSavedStopStartup(String content) throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        Files.writeString(directory.resolve("guard.json"), switch (content) {
            case "too many" -> java.util.stream.IntStream.range(0, 129).mapToObj(index -> "\"K" + index + "\":\"\"")
                    .collect(java.util.stream.Collectors.joining(",", "{", "}"));
            case "too large" -> "{\"TOKEN\":\"" + "x".repeat(8 * 1024) + "\"}";
            default -> content;
        });
        assertThatThrownBy(() -> source("""
                {"packages":[{"id":"guard","revision":"3","archive":"guard.tar.gz",
                  "target":{"platform":"linux","arch":"any"},"settings":"guard.json"}]}"""))
                .hasRootCauseMessage(directory.resolve("guard.json")
                        + " has an invalid name or value, more than 128 entries or more than 8 KiB");
    }

    @Test
    void theListNeedsExtensionPackagesEnabled() {
        var properties = new ManagedAgentProperties();
        properties.getExtensions().setPlatformPackagesFile("/etc/qwen/packages.json");
        assertThatThrownBy(() -> properties.getExtensions().validate()).hasMessageContaining("platform-packages-file");
        properties.getExtensions().setEnabled(true);
        properties.getExtensions().validate();
    }

    @Test
    void aListWithoutAnArchiveDirectoryStopsStartup() throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        var properties = properties(list(1));
        properties.getExtensions().setEnabled(true);
        var runner = new ApplicationContextRunner().withConfiguration(AutoConfigurations.of(PlatformPackageAutoConfiguration.class))
                .withBean(ManagedAgentProperties.class, () -> properties)
                .withBean("managedAgentObjectMapper", ObjectMapper.class, ObjectMapper::new)
                .withBean(ExtensionPackageRepository.class, () -> mock(ExtensionPackageRepository.class))
                .withBean(ManagedWorkspaceRegistry.class, () -> mock(ManagedWorkspaceRegistry.class))
                .withBean(ExtensionArchives.class, () -> new ManagedExtensionArchiveStore(properties))
                .withBean(ManagedExtensionPackageService.class);
        runner.run(context -> assertThat(context).getFailure().hasRootCauseMessage("Platform packages need"
                + " qwen.managed-agent.extensions.enabled and qwen.managed-agent.extensions.artifact-directory"));
        properties.getExtensions().setArtifactDirectory(directory.toString());
        runner.run(context -> assertThat(context).hasNotFailed());
    }

    @Test
    void theBeanIsEmptyWithoutAListAndBacksOffForAnApplicationSource() {
        var runner = new ApplicationContextRunner().withConfiguration(AutoConfigurations.of(PlatformPackageAutoConfiguration.class))
                .withBean(ManagedAgentProperties.class, ManagedAgentProperties::new);
        runner.run(context -> assertThat(context.getBean(ManagedPlatformPackageSource.class).platformPackages()).isEmpty());
        var custom = mock(ManagedPlatformPackageSource.class);
        runner.withBean(ManagedPlatformPackageSource.class, () -> custom)
                .run(context -> assertThat(context.getBean(ManagedPlatformPackageSource.class)).isSameAs(custom));
    }

    @Test
    void acceptsAtMostThirtyTwoPackages() throws Exception {
        Files.writeString(directory.resolve("guard.tar.gz"), "guard bytes");
        assertThat(source(list(32)).platformPackages()).hasSize(32);
        assertThatThrownBy(() -> source(list(33))).isInstanceOf(IllegalStateException.class)
                .hasRootCauseMessage("At most 32 packages with distinct IDs are allowed");
    }

    private static String list(int count) {
        List<String> items = java.util.stream.IntStream.range(0, count).mapToObj(index -> "{\"id\":\"p" + index
                + "\",\"revision\":\"1\",\"archive\":\"guard.tar.gz\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}").toList();
        return "{\"packages\":[" + String.join(",", items) + "]}";
    }

    private FilePlatformPackageSource source(String content) throws IOException {
        return new FilePlatformPackageSource(properties(content));
    }

    private ManagedAgentProperties properties(String content) throws IOException {
        var properties = new ManagedAgentProperties();
        properties.getExtensions().setPlatformPackagesFile(
                Files.writeString(directory.resolve("packages.json"), content).toString());
        return properties;
    }
}
