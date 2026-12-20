package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.assertj.core.api.Assertions.assertThat;

class PlacementAdmissionGuardTest {
    @Test
    void serializesConcurrentAdmissionsSoOnlyOneConsumesTheLastSlot() throws Exception {
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:placement-guard-" + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(dataSource);
        var jdbc = new JdbcTemplate(dataSource);
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = "tenant-guard";
        String pool = "pool-ws";
        String member = "ws-local";
        String storage = "st-local";
        byte[] cfg = ManagedSchemaKeys.identity("config-1");
        byte[] pol = ManagedSchemaKeys.identity("policy-1");
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'REGISTERED', 'LOCAL', 1, '{}', 1, 1, 1)",
                tenant, storage, ManagedSchemaKeys.identity("local:" + storage));
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, 'Local', ?, ?, 'ACTIVE', 1, 1)",
                tenant, member, storage, cfg, pol);
        jdbc.update("INSERT INTO ma_workspace_pool_member (tenant_id, pool_workspace_id, member_id,"
                        + " node_id, member_workspace_id, mirror_state, priority_weight, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'm1', 'local', ?, 'READY', 100, 1, 1)",
                tenant, pool, member);
        var guard = new PlacementAdmissionGuard(jdbc, new ObjectMapper());
        ExecutorService poolExec = Executors.newFixedThreadPool(4);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<String>> futures = new ArrayList<>();
        try {
            for (int i = 0; i < 4; i++) {
                String sessionId = "sess-" + i;
                futures.add(poolExec.submit(() -> {
                    start.await();
                    try {
                        transaction.executeWithoutResult(status -> {
                            guard.reserve(tenant, pool, "local", member, 1, 1);
                            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                                            + " workspace_id, workspace_generation, workspace_storage_id,"
                                            + " cwd_relative, context_config_ref, context_revision,"
                                            + " workspace_config_ref, workspace_policy_ref, owner_only,"
                                            + " owner_actor_key, creator_actor_key, gmt_create, gmt_modified)"
                                            + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?,"
                                            + " 1, 'actor', 'actor', 1, 1)",
                                    tenant, sessionId, member, storage, cfg, cfg, pol);
                        });
                        return "ok";
                    } catch (ManagedAgentException error) {
                        return error.getCode();
                    }
                }));
            }
            start.countDown();
            List<String> outcomes = new ArrayList<>();
            for (Future<String> future : futures) {
                outcomes.add(future.get());
            }
            assertThat(outcomes.stream().filter("ok"::equals).count()).isEqualTo(1);
            assertThat(outcomes.stream()
                    .filter("compute_node_capacity_exhausted"::equals).count()).isEqualTo(3);
        } finally {
            poolExec.shutdownNow();
        }
    }
}
