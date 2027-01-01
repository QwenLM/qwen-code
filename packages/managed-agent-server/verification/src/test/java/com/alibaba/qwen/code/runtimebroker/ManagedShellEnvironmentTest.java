package com.alibaba.qwen.code.runtimebroker;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** The same fixture file drives the TypeScript rule in packages/core. */
class ManagedShellEnvironmentTest {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void agreesWithTheSharedFixtures() throws Exception {
        JsonNode fixture = json.readTree(Path.of("..", "..", "core", "src", "managed-runtime", "contracts",
                "managed-shell-environment-v1.fixtures.json").toFile());
        for (JsonNode key : fixture.required("acceptedKeys")) {
            assertThat(ManagedShellEnvironment.isKey(key.asText())).as(key.asText()).isTrue();
            assertThat(ManagedShellEnvironment.allowlist(List.of(key.asText()))).containsExactly(key.asText());
        }
        for (JsonNode key : fixture.required("refusedKeys")) {
            assertThat(ManagedShellEnvironment.isKey(key.asText())).as(key.asText()).isFalse();
            assertThatThrownBy(() -> ManagedShellEnvironment.allowlist(List.of(key.asText())))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        for (JsonNode value : fixture.required("accepted")) {
            assertThat(json.<JsonNode>valueToTree(ManagedShellEnvironment.parse(value))).isEqualTo(value);
        }
        for (JsonNode value : fixture.required("refused")) {
            assertThatThrownBy(() -> ManagedShellEnvironment.parse(value))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        List<String> names = java.util.stream.IntStream.range(0, 33).mapToObj(index -> "K" + index).toList();
        assertThat(ManagedShellEnvironment.allowlist(names.subList(0, 32))).hasSize(32);
        assertThatThrownBy(() -> ManagedShellEnvironment.allowlist(names)).isInstanceOf(IllegalArgumentException.class);
        assertThat(fixture.required("accepted")).isNotEmpty();
        assertThat(fixture.required("refused")).isNotEmpty();
    }

    @Test
    void errorsNameTheVariableAndNeverItsValue() {
        assertThatThrownBy(() -> ManagedShellEnvironment.parse(json.createObjectNode().put("PROJECT_ID", "private\u0000")))
                .hasMessageContaining("PROJECT_ID").hasMessageNotContaining("private");
    }
}
