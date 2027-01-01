package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.springframework.http.converter.json.Jackson2ObjectMapperBuilder;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class SessionModelConfigTest {
    private final ObjectMapper json = Jackson2ObjectMapperBuilder.json().build();

    @Test
    void preservesHistoricalWireJsonAndDigest() throws Exception {
        var config = config("synthetic-key-a");
        assertThat(json.writeValueAsString(config.wireValue())).isEqualTo(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"synthetic-key-a\","
                        + "\"generation_config\":{\"temperature\":0.4}}");
        assertThat(config.digest()).isEqualTo(
                "sha256:3d201abd9923bc43dea7629963073a1c64ff4f4bf60460da13de82cc93df6023");
    }

    @Test
    void preservesAbsentAndEmptyGenerationAndRejectsNulls() {
        assertThat(SessionModelConfig.parse(null)).isNull();
        ObjectNode value = (ObjectNode) json.valueToTree(config("key").wireValue());
        value.remove("generation_config");
        SessionModelConfig absent = SessionModelConfig.parse(value);
        assertThat(absent.wireValue()).doesNotContainKey("generation_config");
        assertThatThrownBy(() -> absent.wireValue().put("model", "changed"))
                .isInstanceOf(UnsupportedOperationException.class);

        value.set("generation_config", json.createObjectNode());
        SessionModelConfig empty = SessionModelConfig.parse(value);
        assertThat(empty.wireValue()).containsEntry("generation_config", Map.of());
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) empty.wireValue()
                .get("generation_config");
        assertThatThrownBy(() -> generation.put("temperature", 1))
                .isInstanceOf(UnsupportedOperationException.class);

        value.putNull("generation_config");
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        value.set("generation_config", json.createObjectNode().putNull("temperature"));
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
    }

    @Test
    void normalizesSamplingNumberTypesBeforeDigesting() throws Exception {
        SessionModelConfig config = SessionModelConfig.parse(json.readTree(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"key\","
                        + "\"generation_config\":{\"top_k\":1e0,\"max_tokens\":1.0,"
                        + "\"max_completion_tokens\":1.0,\"max_new_tokens\":1e0,"
                        + "\"seed\":1,\"temperature\":1}}"));
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) config.wireValue()
                .get("generation_config");
        for (String field : List.of("top_k", "max_tokens", "max_completion_tokens", "max_new_tokens", "seed")) {
            assertThat(generation.get(field)).isInstanceOf(Integer.class).isEqualTo(1);
        }
        assertThat(generation.get("temperature")).isInstanceOf(Double.class).isEqualTo(1.0);
        assertThat(config.digest()).isEqualTo(SessionModelConfig.parse(
                json.valueToTree(config.wireValue())).digest());
    }

    @Test
    void keepsTheOutputBudgetUnderTheKeyTheCallerChose() throws Exception {
        Map<String, SessionModelConfig> byKey = new LinkedHashMap<>();
        for (String key : List.of("max_tokens", "max_completion_tokens", "max_new_tokens")) {
            byKey.put(key, SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai",
                    "model", "gpt-5.5", "base_url", "https://models.example/v1", "api_key", "key",
                    "generation_config", Map.of(key, 4096)))));
        }
        byKey.forEach((key, config) -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> generation = (Map<String, Object>) config.wireValue().get("generation_config");
            assertThat(generation).containsOnly(Map.entry(key, 4096));
        });
        assertThat(byKey.values().stream().map(SessionModelConfig::digest).distinct()).hasSize(3);
        assertThat(json.writeValueAsString(byKey.get("max_completion_tokens").wireValue()))
                .contains("\"generation_config\":{\"max_completion_tokens\":4096}");
    }

    @Test
    void validatesConnectionAndGenerationFieldsWithoutLeakingSecrets() {
        for (var override : List.of(Map.of("protocol", "qwen-oauth"), Map.of("base_url", "file:///tmp/model"),
                Map.of("base_url", "https://user:password@models.example/v1"), Map.of("api_key", "bad\nkey"),
                Map.of("generation_config", Map.of("temperature", 3)), Map.of("generation_config", Map.of("max_tokens", 0.5)),
                Map.of("generation_config", Map.of("max_completion_tokens", 0)),
                Map.of("generation_config", Map.of("max_new_tokens", 2.5)),
                Map.of("generation_config", Map.of("max_output_tokens", 1024)),
                Map.of("unknown", "private-secret"))) {
            var value = json.valueToTree(config("private-secret").wireValue()).deepCopy();
            ((ObjectNode) value).setAll((ObjectNode) json.valueToTree(override));
            assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        }
        assertThat(config("private-secret").toString()).doesNotContain("private-secret");
    }

    private SessionModelConfig config(String key) {
        return SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai", "model", "session-model",
                "base_url", "https://models.example/v1", "api_key", key, "generation_config", Map.of("temperature", 0.4))));
    }

    private static void assertCode(Runnable work, String code) {
        assertThatThrownBy(work::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
