package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedSkillActivationProjectionTest {
    private static final String DIGEST = "a".repeat(64);
    private JdbcTemplate jdbc;
    private JdbcManagedExtensionRecordStore store;

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:skill_act_" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new JdbcManagedExtensionRecordStore(jdbc);
    }

    @Test
    void projectsSkillActivationRevisionsAndReplacesResourceRefRetention() {
        String sessionId = "session-1";
        String raw1 = "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                + "\"operationId\":\"skill-activation:p1:c1\",\"revision\":1,\"previousRecordRef\":null}";
        byte[] bytes1 = raw1.getBytes(StandardCharsets.UTF_8);
        String digest1 = DigestUtils.sha256Hex(bytes1);
        String res1Id = "res-skill-1";
        StoredResource res1 = new StoredResource(res1Id, "managed-skill_activation", 1, bytes1.length, digest1, bytes1);

        String ref1Json = "{\"resourceId\":\"" + res1Id + "\",\"kind\":\"managed-skill_activation\","
                + "\"schemaVersion\":1,\"byteLength\":" + bytes1.length + ",\"digest\":\"" + digest1 + "\"}";
        String event1 = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-1\","
                + "\"occurredAt\":1000,\"sessionKey\":{\"tenantId\":\"tenant\",\"workspaceId\":\"workspace\",\"sessionId\":\"" + sessionId + "\"},"
                + "\"kind\":\"domain.committed\",\"payload\":{\"domain\":\"skill_activation\",\"version\":1,\"operationId\":\"skill-activation:p1:c1\","
                + "\"recordRef\":" + ref1Json + "}}}";

        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                + " VALUES ('tenant', 'workspace', ?, ?, 'managed-skill_activation', 1, ?, ?, 'INLINE', ?, 'COMMITTED', 1000)",
                sessionId, res1Id, bytes1.length, digest1, bytes1);

        store.apply("tenant", "workspace", sessionId, 1, 1,
                event1.getBytes(StandardCharsets.UTF_8), Map.of(res1Id, res1)::get, 1000L);

        var ref = store.diagnosticSkillActivationRef("tenant", sessionId);
        assertThat(ref).isPresent();
        assertThat(ref.get().path("resourceId").asText()).isEqualTo(res1Id);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = 'tenant' AND session_id = ? AND resource_id = ?",
                Integer.class, sessionId, res1Id)).isEqualTo(1);

        String raw2 = "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":["
                + "{\"skillName\":\"ops:diag\",\"extensionId\":\"ext_1\",\"packageRevision\":1,"
                + "\"packageDigest\":\"" + DIGEST + "\",\"promptId\":\"p1\",\"callId\":\"c2\","
                + "\"policyVersion\":\"v1:abc\",\"requestedRules\":[\"Read\"],\"grantedRules\":[\"Read\"],"
                + "\"refusedGrants\":[]}],\"operationId\":\"skill-activation:p1:c2\",\"revision\":2,"
                + "\"previousRecordRef\":" + ref1Json + "}";
        byte[] bytes2 = raw2.getBytes(StandardCharsets.UTF_8);
        String digest2 = DigestUtils.sha256Hex(bytes2);
        String res2Id = "res-skill-2";
        StoredResource res2 = new StoredResource(res2Id, "managed-skill_activation", 1, bytes2.length, digest2, bytes2);

        String event2 = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"v\":1,\"sequence\":2,\"eventId\":\"evt-2\","
                + "\"occurredAt\":2000,\"sessionKey\":{\"tenantId\":\"tenant\",\"workspaceId\":\"workspace\",\"sessionId\":\"" + sessionId + "\"},"
                + "\"kind\":\"domain.committed\",\"payload\":{\"domain\":\"skill_activation\",\"version\":1,\"operationId\":\"skill-activation:p1:c2\","
                + "\"recordRef\":{\"resourceId\":\"" + res2Id + "\",\"kind\":\"managed-skill_activation\","
                + "\"schemaVersion\":1,\"byteLength\":" + bytes2.length + ",\"digest\":\"" + digest2 + "\"}}}}";

        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                + " VALUES ('tenant', 'workspace', ?, ?, 'managed-skill_activation', 1, ?, ?, 'INLINE', ?, 'COMMITTED', 2000)",
                sessionId, res2Id, bytes2.length, digest2, bytes2);

        store.apply("tenant", "workspace", sessionId, 2, 1,
                event2.getBytes(StandardCharsets.UTF_8), Map.of(res1Id, res1, res2Id, res2)::get, 2000L);

        var ref2 = store.diagnosticSkillActivationRef("tenant", sessionId);
        assertThat(ref2).isPresent();
        assertThat(ref2.get().path("resourceId").asText()).isEqualTo(res2Id);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = 'tenant' AND session_id = ? AND resource_id = ?",
                Integer.class, sessionId, res1Id)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = 'tenant' AND session_id = ? AND resource_id = ?",
                Integer.class, sessionId, res2Id)).isEqualTo(1);
    }
}
