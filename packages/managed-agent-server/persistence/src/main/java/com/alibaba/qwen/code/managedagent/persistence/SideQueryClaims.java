package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Claim;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Objects;

/** Persists, verifies, and deterministically reconstructs bound side-query claims. */
final class SideQueryClaims {
    private SideQueryClaims() {}

    static Claim issue(JdbcTemplate jdbc, WriterCredentialPolicy credentials, String tenant, String id,
            String instance, String boot, long generation) {
        String token = credentials.sideQueryClaim(tenant, id, instance, boot, generation);
        jdbc.update("UPDATE ma_side_query SET claim_instance_id=?,claim_boot_id=?,claim_generation=?,claim_token_hash=?"
                + " WHERE tenant_id=? AND query_id=?", instance, boot, generation, ManagedSchemaKeys.key(token), tenant, id);
        return new Claim(instance, boot, generation, token);
    }

    static Claim reconstruct(JdbcTemplate jdbc, WriterCredentialPolicy credentials, String tenant, String session, String id) {
        if (!credentials.isBound()) {
            return null;
        }
        return jdbc.query("SELECT claim_instance_id,claim_boot_id,claim_generation,claim_token_hash"
                        + " FROM ma_side_query WHERE tenant_id=? AND session_id=? AND query_id=?",
                rs -> {
                    if (!rs.next()) {
                        return null;
                    }
                    String instance = rs.getString(1);
                    String boot = rs.getString(2);
                    long generation = rs.getLong(3);
                    String hash = rs.getString(4);
                    if (instance == null || boot == null || generation <= 0 || hash == null) {
                        return null;
                    }
                    String token = credentials.sideQueryClaim(tenant, id, instance, boot, generation);
                    return Objects.equals(hash, ManagedSchemaKeys.key(token))
                            ? new Claim(instance, boot, generation, token) : null;
                }, tenant, session, id);
    }

    static void requireMatch(String instance, String boot, long generation, String claimHash, Claim claim) {
        if (claim == null || !Objects.equals(instance, claim.instanceId()) || !Objects.equals(boot, claim.bootId())
                || generation != claim.generation() || claim.token() == null
                || !Objects.equals(claimHash, ManagedSchemaKeys.key(claim.token()))) {
            throw new ManagedAgentException(409, "side_query_claim_conflict",
                    "The side query request could not be completed.");
        }
    }
}
