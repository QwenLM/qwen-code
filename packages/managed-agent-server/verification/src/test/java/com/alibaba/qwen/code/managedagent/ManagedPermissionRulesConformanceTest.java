package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedPermissionRulesConformanceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final OpenApiContract CONTRACT = OpenApiContract.load();
    private static final SdkHarnessRules RULES = new SdkHarnessRules();

    @Test
    void openapiSchemaAndHarnessRulesAlignWithSharedPermissionRulesFixtures() throws IOException {
        JsonNode suite = JSON.readTree(findSharedFixture().toFile());
        assertThat(suite.required("contract").asText()).isEqualTo("permission-rules/1");
        JsonNode limits = suite.required("limits");
        assertThat(CONTRACT.node("/components/schemas/ManagedPermissionRules/properties/allow/maxItems").asInt())
                .isEqualTo(limits.required("allowMaxItems").asInt());
        assertThat(CONTRACT.node("/components/schemas/ManagedPermissionRules/properties/ask/maxItems").asInt())
                .isEqualTo(limits.required("askMaxItems").asInt());
        assertThat(CONTRACT.node("/components/schemas/ManagedPermissionRules/properties/deny/maxItems").asInt())
                .isEqualTo(limits.required("denyMaxItems").asInt());

        for (JsonNode entry : suite.required("accepted")) {
            String id = entry.required("id").asText();
            JsonNode rulesNode = entry.required("rules");
            assertThat(CONTRACT.validate("#/components/schemas/ManagedPermissionRules", rulesNode))
                    .as("OpenAPI schema accepts %s", id).isEmpty();
            Map<String, Object> raw = JSON.convertValue(rulesNode, new TypeReference<>() {});
            Map<String, List<String>> validated = RULES.permissionRules(raw);
            JsonNode validatedNode = JSON.valueToTree(validated);
            assertThat(validatedNode).as("SdkHarnessRules preserves %s", id).isEqualTo(rulesNode);
            assertThat(JSON.writeValueAsBytes(validated).length)
                    .as("compact JSON bytes for %s", id)
                    .isEqualTo(entry.required("compactJsonUtf8Bytes").asInt());
            if (entry.required("nonEmpty").asBoolean()) {
                assertThat(RULES.nonEmptyPermissionRules(validated)).isEqualTo(validated);
                var options = new ApiModels.WebShellSessionApproval("default", 1, List.of("default", "auto"),
                        true, false, false, true, true, validated);
                assertThat(CONTRACT.validate("#/components/schemas/WebShellSessionApproval", JSON.valueToTree(options)))
                        .as("WebShellSessionApproval accepts %s", id).isEmpty();
                var result = new ApiModels.WebShellApprovalChangeResult("session", "default", 1, false, false, validated);
                assertThat(CONTRACT.validate("#/components/schemas/WebShellApprovalChangeResult", JSON.valueToTree(result)))
                        .as("WebShellApprovalChangeResult accepts %s", id).isEmpty();
            } else {
                assertThat(RULES.nonEmptyPermissionRules(validated)).isNull();
            }
            var request = Map.of(
                    "sessionId", "session",
                    "approvalMode", "default",
                    "expectedRevision", 0,
                    "idempotencyKey", "key-" + id,
                    "permissionRules", raw);
            assertThat(CONTRACT.validate("#/components/schemas/WebShellChangeApprovalRequest", JSON.valueToTree(request)))
                    .as("WebShellChangeApprovalRequest accepts %s", id).isEmpty();
        }

        for (JsonNode entry : suite.required("rejected")) {
            String id = entry.required("id").asText();
            JsonNode rulesNode = entry.required("rules");
            Map<String, Object> raw = JSON.convertValue(rulesNode, new TypeReference<>() {});
            assertThatThrownBy(() -> RULES.permissionRules(raw))
                    .as("SdkHarnessRules rejects %s", id)
                    .isInstanceOf(IllegalArgumentException.class);
            var schemaErrors = CONTRACT.validate("#/components/schemas/ManagedPermissionRules", rulesNode);
            if (entry.required("openApiValid").asBoolean()) {
                assertThat(schemaErrors).as("OpenAPI allows syntactic shape %s for semantic rejection", id).isEmpty();
            } else {
                assertThat(schemaErrors).as("OpenAPI rejects schema violation %s", id).isNotEmpty();
            }
        }
    }

    private static Path findSharedFixture() {
        Path current = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++) {
            Path candidate = current.resolve(Path.of("packages", "core", "src", "managed-runtime", "contracts",
                    "managed-permission-rules-v1.fixtures.json"));
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
            current = current.getParent();
        }
        throw new AssertionError("Cannot locate managed-permission-rules-v1.fixtures.json");
    }
}
