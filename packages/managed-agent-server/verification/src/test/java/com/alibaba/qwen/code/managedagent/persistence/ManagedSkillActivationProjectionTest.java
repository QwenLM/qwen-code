package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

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

        apply(store, sessionId, 1,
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

        apply(store, sessionId, 2,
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

    @Test
    void rejectsInvalidGenesisChainPredecessorAndBodyWithoutMutatingHeadOrRetention() {
        String sessionId = "session-neg";
        String fakePrevRef = "{\"resourceId\":\"res-other\",\"kind\":\"managed-skill_activation\","
                + "\"schemaVersion\":1,\"byteLength\":2,\"digest\":\"" + DIGEST + "\"}";

        // 1. Genesis with revision != 1 is rejected and leaves no row/ref.
        assertRejectedApply(
                sessionId, 1, "res-bad-gen-rev", "skill-activation:p1:bad1",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:bad1\",\"revision\":2,\"previousRecordRef\":null}",
                Map.of(), "genesis revision");
        assertThat(store.diagnosticSkillActivationRef("tenant", sessionId)).isEmpty();
        assertThat(resourceRefCount(sessionId, null)).isZero();

        // 2. Genesis with non-null previousRecordRef is rejected and leaves no row/ref.
        assertRejectedApply(
                sessionId, 1, "res-bad-gen-prev", "skill-activation:p1:bad2",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:bad2\",\"revision\":1,"
                        + "\"previousRecordRef\":" + fakePrevRef + "}",
                Map.of(), "genesis revision");
        assertThat(store.diagnosticSkillActivationRef("tenant", sessionId)).isEmpty();
        assertThat(resourceRefCount(sessionId, null)).isZero();

        // Commit valid genesis revision 1 as the baseline head.
        String raw1 = "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                + "\"operationId\":\"skill-activation:p1:c1\",\"revision\":1,\"previousRecordRef\":null}";
        StoredResource res1 = insertResource(sessionId, "res-skill-1", raw1, 1000L);
        String ref1Json = refJson(res1);
        apply(store, sessionId, 1,
                domainEvent(sessionId, 1, "skill-activation:p1:c1", ref1Json, 1000L),
                Map.of(res1.resourceId(), res1)::get, 1000L);
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 3. Revision skip (1 -> 3) is rejected without mutating head or ma_resource_ref.
        assertRejectedApply(
                sessionId, 2, "res-skip", "skill-activation:p1:skip",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:skip\",\"revision\":3,"
                        + "\"previousRecordRef\":" + ref1Json + "}",
                Map.of(res1.resourceId(), res1), "revision conflicts");
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 4. Revision replay (1 -> 1) is rejected without mutating head or ma_resource_ref.
        assertRejectedApply(
                sessionId, 2, "res-replay", "skill-activation:p1:replay",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:replay\",\"revision\":1,"
                        + "\"previousRecordRef\":" + ref1Json + "}",
                Map.of(res1.resourceId(), res1), "revision conflicts");
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 5. Predecessor pointing at another resourceId is rejected without mutating head or ma_resource_ref.
        StoredResource otherRes = insertResource(sessionId, "res-other", raw1, 1500L);
        assertRejectedApply(
                sessionId, 2, "res-wrong-prev", "skill-activation:p1:prev",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:prev\",\"revision\":2,"
                        + "\"previousRecordRef\":" + refJson(otherRes) + "}",
                Map.of(res1.resourceId(), res1, otherRes.resourceId(), otherRes), "predecessor conflicts");
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 6. Unknown top-level field is rejected without mutating head or ma_resource_ref.
        assertRejectedApply(
                sessionId, 2, "res-unknown-field", "skill-activation:p1:extra",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:extra\",\"revision\":2,"
                        + "\"previousRecordRef\":" + ref1Json + ",\"extra\":true}",
                Map.of(res1.resourceId(), res1), "must be an object with exactly");
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 7. Over-limit activations array (> 256) is rejected without mutating head or ma_resource_ref.
        StringBuilder tooMany = new StringBuilder();
        for (int i = 0; i < 257; i++) {
            if (i > 0) {
                tooMany.append(',');
            }
            tooMany.append("{}");
        }
        assertRejectedApply(
                sessionId, 2, "res-over-limit", "skill-activation:p1:limit",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[" + tooMany + "],"
                        + "\"operationId\":\"skill-activation:p1:limit\",\"revision\":2,"
                        + "\"previousRecordRef\":" + ref1Json + "}",
                Map.of(res1.resourceId(), res1), "Invalid skill activation record body");
        assertHeadIntact(sessionId, res1.resourceId(), 1);

        // 8. Mismatched operationId between payload and body is rejected.
        assertRejectedApply(
                sessionId, 2, "res-bad-op", "skill-activation:p1:payload-op",
                "{\"kind\":\"hosted-skill-activations\",\"formatVersion\":1,\"activations\":[],"
                        + "\"operationId\":\"skill-activation:p1:body-op\",\"revision\":2,"
                        + "\"previousRecordRef\":" + ref1Json + "}",
                Map.of(res1.resourceId(), res1), "Invalid skill activation record body");
        assertHeadIntact(sessionId, res1.resourceId(), 1);
    }

    private StoredResource insertResource(String sessionId, String resourceId, String rawJson, long createdAt) {
        byte[] bytes = rawJson.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                        + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES ('tenant', 'workspace', ?, ?, 'managed-skill_activation', 1, ?, ?, 'INLINE', ?, 'COMMITTED', ?)",
                sessionId, resourceId, bytes.length, digest, bytes, createdAt);
        return new StoredResource(resourceId, "managed-skill_activation", 1, bytes.length, digest, bytes);
    }

    private static String refJson(StoredResource resource) {
        return "{\"resourceId\":\"" + resource.resourceId() + "\",\"kind\":\"managed-skill_activation\","
                + "\"schemaVersion\":1,\"byteLength\":" + resource.byteLength()
                + ",\"digest\":\"" + resource.digest() + "\"}";
    }

    private static byte[] domainEvent(
            String sessionId, long sequence, String operationId, String refJson, long occurredAt) {
        String event = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"v\":1,\"sequence\":" + sequence
                + ",\"eventId\":\"evt-" + sequence + "-" + operationId + "\",\"occurredAt\":" + occurredAt
                + ",\"sessionKey\":{\"tenantId\":\"tenant\",\"workspaceId\":\"workspace\",\"sessionId\":\"" + sessionId + "\"},"
                + "\"kind\":\"domain.committed\",\"payload\":{\"domain\":\"skill_activation\",\"version\":1,"
                + "\"operationId\":\"" + operationId + "\",\"recordRef\":" + refJson + "}}}";
        return event.getBytes(StandardCharsets.UTF_8);
    }

    private void assertRejectedApply(
            String sessionId,
            long sequence,
            String resourceId,
            String operationId,
            String rawBody,
            Map<String, StoredResource> existingResources,
            String expectedMessageFragment) {
        StoredResource candidate = insertResource(sessionId, resourceId, rawBody, 2000L + sequence);
        Map<String, StoredResource> lookup = new HashMap<>(existingResources);
        lookup.put(candidate.resourceId(), candidate);
        byte[] event = domainEvent(sessionId, sequence, operationId, refJson(candidate), 2000L + sequence);
        assertThatThrownBy(() -> apply(store, sessionId, sequence, event, lookup::get, 2000L + sequence))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getMessage()).containsIgnoringCase(expectedMessageFragment);
                });
    }

    private void assertHeadIntact(String sessionId, String expectedResourceId, long expectedRevision) {
        var head = store.diagnosticSkillActivationRef("tenant", sessionId);
        assertThat(head).isPresent();
        assertThat(head.get().path("resourceId").asText()).isEqualTo(expectedResourceId);
        Long revision = jdbc.queryForObject(
                "SELECT revision FROM ma_session_record WHERE tenant_id = 'tenant' AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND domain = 'skill_activation'",
                Long.class, sessionId);
        assertThat(revision).isEqualTo(expectedRevision);
        assertThat(resourceRefCount(sessionId, expectedResourceId)).isEqualTo(1);
        assertThat(resourceRefCount(sessionId, null)).isEqualTo(1);
    }

    private Integer resourceRefCount(String sessionId, String resourceId) {
        if (resourceId == null) {
            return jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = 'tenant' AND session_id = ?",
                    Integer.class, sessionId);
        }
        return jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = 'tenant' AND session_id = ? AND resource_id = ?",
                Integer.class, sessionId, resourceId);
    }

    private static void apply(JdbcManagedExtensionRecordStore store, String sessionId, long sequence, byte[] event,
            Function<String, StoredResource> resources, long committedAt) {
        store.apply("tenant", "workspace", sessionId, sequence, 1, event, ManagedExtensionRecordStore.parseRecords(event),
                resources, committedAt);
    }
}
