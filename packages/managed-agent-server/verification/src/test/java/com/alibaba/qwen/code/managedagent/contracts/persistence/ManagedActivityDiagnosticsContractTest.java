package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedActivityDiagnosticsContractTest {
    @Test
    void sharedFixturePreservesUtf8IdentityAndRejectsOpaqueFields() throws Exception {
        JsonNode fixture = new ObjectMapper().readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-execution-diagnostics-v1.fixtures.json").toFile());
        assertThat(ManagedActivityDiagnostics.invocationId(fixture.path("sessionKey").path("tenantId").asText(),
                fixture.path("sessionKey").path("sessionId").asText(), fixture.path("messageId").asText(), 0))
                .isEqualTo(fixture.path("invocationId").asText());
        ManagedActivityDiagnostics.requireEvidence(fixture.path("evidence"));
        ObjectNode bad = fixture.path("evidence").deepCopy();
        bad.put("credential", "private");
        assertThatThrownBy(() -> ManagedActivityDiagnostics.requireEvidence(bad)).isInstanceOf(RuntimeException.class);
    }
}
