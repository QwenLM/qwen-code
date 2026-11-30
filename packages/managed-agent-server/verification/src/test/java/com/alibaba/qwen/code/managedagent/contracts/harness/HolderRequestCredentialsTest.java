package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class HolderRequestCredentialsTest {
    @Test
    void removesAndReissuesOnlyTheStoreWriterTokenAndLeavesOtherBodiesByteForByte() throws Exception {
        byte[] body = ("{\"sessionId\":\"s\",\"managedSessionStore\":{\"writerToken\":\"qwt1_secret\","
                + "\"leaseDurationMs\":45000},\"ratio\":0.10}").getBytes(StandardCharsets.UTF_8);
        byte[] stripped = HolderRequestCredentials.strip(body);
        var json = new ObjectMapper().readTree(stripped);
        assertThat(json.path("managedSessionStore").has("writerToken")).isFalse();
        assertThat(json.path("managedSessionStore").path("leaseDurationMs").asLong()).isEqualTo(45_000);
        assertThat(new String(stripped, StandardCharsets.UTF_8)).doesNotContain("qwt1_secret").contains("0.10");

        byte[] restored = HolderRequestCredentials.restore(stripped, () -> "qwt1_reissued");
        assertThat(new ObjectMapper().readTree(restored).path("managedSessionStore").path("writerToken").asText())
                .isEqualTo("qwt1_reissued");

        for (String other : List.of("{\"decision\":\"approve\"}", "[1]", "not json", "")) {
            byte[] bytes = other.getBytes(StandardCharsets.UTF_8);
            assertThat(HolderRequestCredentials.strip(bytes)).isSameAs(bytes);
            assertThat(HolderRequestCredentials.restore(bytes, () -> {
                throw new AssertionError("No token is issued for a body without a Store connection");
            })).isSameAs(bytes);
        }
        assertThat(HolderRequestCredentials.strip(null)).isNull();
    }
}
