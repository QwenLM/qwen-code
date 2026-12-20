package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class HolderRequestCredentialsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final WriterCredentialPolicy policy = policy();
    private final HolderRequestCredentials credentials = new HolderRequestCredentials(policy, "harness-token");

    @Test
    void removesAndReissuesOnlyTheStoreWriterTokenAndLeavesOtherBodiesByteForByte() throws Exception {
        byte[] body = ("{\"sessionId\":\"s\",\"managedSessionStore\":{\"writerToken\":\"qwt1_secret\","
                + "\"leaseDurationMs\":45000},\"ratio\":0.10}").getBytes(StandardCharsets.UTF_8);
        byte[] stripped = HolderRequestCredentials.strip("/session/s/load", body);
        var json = JSON.readTree(stripped);
        assertThat(json.path("managedSessionStore").has("writerToken")).isFalse();
        assertThat(json.path("managedSessionStore").path("leaseDurationMs").asLong()).isEqualTo(45_000);
        assertThat(new String(stripped, StandardCharsets.UTF_8)).doesNotContain("qwt1_secret").contains("0.10");

        byte[] restored = credentials.restore("tenant", "s", "/session/s/load", stripped, () -> "qwt1_reissued");
        assertThat(JSON.readTree(restored).path("managedSessionStore").path("writerToken").asText())
                .isEqualTo("qwt1_reissued");

        for (String other : List.of("{\"decision\":\"approve\",\"token\":\"kept\"}", "[1]", "not json", "")) {
            byte[] bytes = other.getBytes(StandardCharsets.UTF_8);
            assertThat(HolderRequestCredentials.strip("/session/s/client-files", bytes)).isSameAs(bytes);
            assertThat(credentials.restore("tenant", "s", "/session/s/client-files", bytes, () -> {
                throw new AssertionError("No token is issued for a body without a Store connection");
            })).isSameAs(bytes);
        }
        assertThat(HolderRequestCredentials.strip("/capabilities", null)).isNull();
    }

    @Test
    void aSideQuerySubmitIsStoredWithoutItsClaimAndStoreTokensAndDeliveredWithBoth() throws Exception {
        String claim = policy.sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1);
        byte[] body = JSON.writeValueAsBytes(JSON.readTree("{\"queryId\":\"query\",\"sessionId\":\"s\",\"claim\":"
                + "{\"instanceId\":\"pod-a\",\"bootId\":\"boot-a\",\"generation\":1,\"token\":\"" + claim + "\"},"
                + "\"store\":{\"baseUrl\":\"http://java/side-queries/query\",\"tenantId\":\"tenant\","
                + "\"token\":\"harness-token\"}}"));

        byte[] stripped = HolderRequestCredentials.strip("/side-queries", body);
        assertThat(new String(stripped, StandardCharsets.UTF_8)).doesNotContain(claim).doesNotContain("harness-token");

        JsonNode restored = JSON.readTree(credentials.restore("tenant", "s", "/side-queries", stripped, () -> {
            throw new AssertionError("A side query carries no writer token");
        }));
        assertThat(restored).isEqualTo(JSON.readTree(body));
    }

    @Test
    void aSideQueryStatusOrCancelTakesItsQueryFromThePath() throws Exception {
        String claim = policy.sideQueryClaim("tenant", "query 1", "pod-a", "boot-a", 3);
        byte[] body = JSON.writeValueAsBytes(JSON.readTree("{\"claim\":{\"instanceId\":\"pod-a\",\"bootId\":"
                + "\"boot-a\",\"generation\":3,\"token\":\"" + claim + "\"}}"));
        for (String path : List.of("/side-queries/query+1/status", "/side-queries/query+1/cancel")) {
            byte[] stripped = HolderRequestCredentials.strip(path, body);
            assertThat(new String(stripped, StandardCharsets.UTF_8)).doesNotContain(claim);
            assertThat(JSON.readTree(credentials.restore("tenant", "s", path, stripped, () -> null)))
                    .isEqualTo(JSON.readTree(body));
        }
        // The claim is bound to the tenant of the item that delivers it.
        byte[] stripped = HolderRequestCredentials.strip("/side-queries/query+1/status", body);
        assertThat(JSON.readTree(credentials.restore("other", "s", "/side-queries/query+1/status", stripped,
                () -> null)).path("claim").path("token").asText()).isNotEqualTo(claim);
    }

    @Test
    void aClientFilesRegistrationIsStoredWithoutItsTokenAndDeliveredWithItAgain() throws Exception {
        String token = policy.clientFilesToken("tenant", "s", "local-files", "nonce");
        byte[] body = JSON.writeValueAsBytes(JSON.readTree("{\"action\":\"register\",\"serverId\":\"local-files\","
                + "\"generation\":2,\"url\":\"http://java/mcp\",\"token\":\"" + token + "\",\"tokenNonce\":\"nonce\"}"));

        byte[] stripped = HolderRequestCredentials.strip("/session/s/client-files", body);
        assertThat(JSON.readTree(stripped).has("token")).isFalse();
        assertThat(JSON.readTree(credentials.restore("tenant", "s", "/session/s/client-files", stripped, () -> null)))
                .isEqualTo(JSON.readTree(body));

        byte[] unregister = "{\"action\":\"unregister\",\"generation\":2}".getBytes(StandardCharsets.UTF_8);
        assertThat(HolderRequestCredentials.strip("/session/s/client-files", unregister)).isSameAs(unregister);
    }

    private static WriterCredentialPolicy policy() {
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        return new WriterCredentialPolicy(properties);
    }
}
