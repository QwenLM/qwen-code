package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedExtensionPackageContractTest {
    @Test
    void compiledSkillMetadataUsesHostedUtf8Limits() {
        assertThat(new StandaloneSkill("review:review", "界".repeat(1365) + "x", true, 4300).description()).hasSize(1366);
        assertThatThrownBy(() -> new StandaloneSkill("review:review", "界".repeat(1366), true, 4300))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void validatesManifestWithoutResolvingHostEnvironment() throws Exception {
        var json = new ObjectMapper();
        var service = new ManagedExtensionPackageService(null, null, null, null, json);
        var manifest = new Manifest(1, 1, "complete", "1.0.0",
                new Target("linux", "any"), List.of("skills", "settings", "workflows"));
        String encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(manifest));
        assertThat(service.decodeManifest(encoded)).isEqualTo(manifest);
        var mixedVersion = new Manifest(1, 2, "mixed", "1.0.0", new Target("linux", "any"), List.of("mcp"));
        assertThatThrownBy(() -> service.decodeManifest(Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(mixedVersion))))
                .isInstanceOf(ManagedAgentException.class);
        String invalid = Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(Map.of(
                "schemaVersion", 1, "compilerVersion", 1, "name", "complete", "version", "1.0",
                "target", Map.of("platform", "windows", "arch", "x64"), "components", List.of("skills"))));
        assertThatThrownBy(() -> service.decodeManifest(invalid)).isInstanceOf(ManagedAgentException.class);
        assertThat(new SettingsCommand(0, Map.of("API_KEY", "private-value")).toString()).doesNotContain("private-value");
    }
}
