package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import javax.sql.DataSource;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/** Runs the placement/grant/release cases against the real canonical MySQL schema. */
@Execution(ExecutionMode.SAME_THREAD)
public class HarnessPlacementMySqlIT extends HarnessPlacementStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource source() {
        return database.initializedSource();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void aLifecycleClaimNamesAHeldTenantGuardWithinItsBound(boolean placementGuard) throws Exception {
        requireBoundedLifecycleGuardWait(placementGuard);
    }

    @Test
    void placementOfAndUnambiguousLookupUseSessionIdIndex() {
        String tenant = "index-tenant";
        String targetSession = UUID.randomUUID().toString();
        for (int index = 0; index < 100; index++) {
            String extra = UUID.randomUUID().toString();
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_instance_id,"
                            + " harness_owner_boot_id, harness_placement_epoch, harness_placement_state,"
                            + " gmt_create, gmt_modified)"
                            + " VALUES (?, ?, 'qwen-code', 'pod-a', 'boot-a', 1, 'ACTIVE', 1, 1)",
                    tenant, extra);
        }
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_instance_id,"
                        + " harness_owner_boot_id, harness_placement_epoch, harness_placement_state,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'pod-a', 'boot-a', 1, 'ACTIVE', 1, 1)",
                tenant, targetSession);
        jdbc.execute("ANALYZE TABLE ma_session");

        List<java.util.Map<String, Object>> placementPlan = jdbc.queryForList(
                "EXPLAIN SELECT tenant_id, session_id, workspace_id, harness_instance_id, harness_owner_boot_id,"
                        + " harness_placement_epoch, harness_placement_state FROM ma_session"
                        + " WHERE harness_instance_id = ? AND harness_owner_boot_id = ? AND session_id = ? LIMIT 2",
                "pod-a", "boot-a", targetSession);
        assertThat(placementPlan).singleElement().satisfies(row -> {
            assertThat(row.get("key")).isEqualTo("idx_ma_session_session_id");
            assertThat(((Number) row.get("rows")).longValue()).isLessThanOrEqualTo(2L);
        });
        assertThat(placements.placementOf("pod-a", "boot-a", targetSession))
                .isEqualTo(new Placement(tenant, targetSession, null, "pod-a", "boot-a", 1L, "ACTIVE"));

        List<java.util.Map<String, Object>> unambiguousPlan = jdbc.queryForList(
                "EXPLAIN SELECT COUNT(*) FROM ma_session WHERE session_id = ?", targetSession);
        assertThat(unambiguousPlan).singleElement().satisfies(row -> {
            assertThat(row.get("key")).isEqualTo("idx_ma_session_session_id");
            assertThat(String.valueOf(row.get("extra"))).contains("Using index");
        });
    }
}
