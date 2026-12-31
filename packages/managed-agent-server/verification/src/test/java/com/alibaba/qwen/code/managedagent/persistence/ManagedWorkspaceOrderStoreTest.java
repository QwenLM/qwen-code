package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedWorkspaceOrderStoreTest {
    private ManagedSchemaJdbcTemplate jdbc;
    private ManagedWorkspaceOrderStore store;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:workspace-order-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        jdbc = new ManagedSchemaJdbcTemplate(dataSource());
        store = new ManagedWorkspaceOrderStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc));
    }

    @Test
    void returnsEmptyByDefaultAndRoundTripsReadableWorkspacesInOrder() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-3", "actor-a", "OWNER");

        assertThat(store.get("tenant-a", "actor-a")).isEmpty();

        List<String> saved = store.set("tenant-a", "actor-a", List.of("ws-3", "ws-1", "ws-2", "ws-1"));
        assertThat(saved).containsExactly("ws-3", "ws-1", "ws-2");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-3", "ws-1", "ws-2");

        List<String> updated = store.set("tenant-a", "actor-a", List.of("ws-2", "ws-3"));
        assertThat(updated).containsExactly("ws-2", "ws-3");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-2", "ws-3");
    }

    @Test
    void silentlyOmitsUnreadableAndRevokedWorkspacesWithoutLeakingExistence() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-secret", "actor-b", "OWNER");
        seedWorkspace("tenant-b", "ws-other-tenant", "actor-a", "OWNER");

        List<String> saved = store.set("tenant-a", "actor-a",
                List.of("ws-secret", "ws-2", "ws-missing", "ws-other-tenant", "ws-1"));
        assertThat(saved).containsExactly("ws-2", "ws-1");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-2", "ws-1");

        // Revoking a grant later must omit that workspace on read.
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                "tenant-a", "ws-2", "actor-a");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");

        // Saving only unreadable IDs clears the stored order.
        assertThat(store.set("tenant-a", "actor-a", List.of("ws-secret"))).isEmpty();
        assertThat(store.get("tenant-a", "actor-a")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_actor_workspace_order", Integer.class)).isZero();
    }

    @Test
    void isolatesOrdersByTenantAndActorAndClearsOnEmptyList() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "OPERATOR");
        grant("tenant-a", "ws-1", "actor-b", "OPERATOR");
        grant("tenant-a", "ws-2", "actor-b", "OPERATOR");
        seedWorkspace("tenant-b", "ws-1", "actor-a", "OPERATOR");
        seedWorkspace("tenant-b", "ws-2", "actor-a", "OPERATOR");

        store.set("tenant-a", "actor-a", List.of("ws-2", "ws-1"));
        store.set("tenant-a", "actor-b", List.of("ws-1", "ws-2"));
        store.set("tenant-b", "actor-a", List.of("ws-1"));

        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-2", "ws-1");
        assertThat(store.get("tenant-a", "actor-b")).containsExactly("ws-1", "ws-2");
        assertThat(store.get("tenant-b", "actor-a")).containsExactly("ws-1");

        assertThat(store.set("tenant-a", "actor-a", List.of())).isEmpty();
        assertThat(store.get("tenant-a", "actor-a")).isEmpty();
        assertThat(store.get("tenant-a", "actor-b")).containsExactly("ws-1", "ws-2");
    }

    @Test
    void hidesRemovedWorkspacesKeptForRestoration() {
        seedWorkspace("tenant-a", "ws-live", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-removed", "actor-a", "OPERATOR");
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED'"
                + " WHERE tenant_id = ? AND workspace_id = ?", "tenant-a", "ws-removed");

        assertThat(store.set("tenant-a", "actor-a", List.of("ws-removed", "ws-live")))
                .containsExactly("ws-live");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-live");
    }

    @Test
    void validatesActorAndWorkspaceIdBounds() {
        assertThatThrownBy(() -> store.get("tenant-a", null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(), e -> ((ManagedAgentException) e).getCode())
                .containsExactly(401, "actor_required");
        assertThatThrownBy(() -> store.set("tenant-a", " ", List.of()))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(), e -> ((ManagedAgentException) e).getCode())
                .containsExactly(401, "actor_required");
        assertThatThrownBy(() -> store.set("tenant-a", "actor-a", null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(), e -> ((ManagedAgentException) e).getCode())
                .containsExactly(400, "invalid_request");
        assertThatThrownBy(() -> store.set("tenant-a", "actor-a", java.util.Collections.singletonList(null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus())
                .isEqualTo(400);
        for (String bad : List.of("", " ", " ws-1", "ws-1 ", "ws\n1", "a".repeat(129))) {
            assertThatThrownBy(() -> store.set("tenant-a", "actor-a", List.of(bad)))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(e -> ((ManagedAgentException) e).getStatus())
                    .isEqualTo(400);
        }
        List<String> tooMany = new ArrayList<>();
        for (int i = 0; i <= ManagedWorkspaceOrderStore.MAX_WORKSPACE_IDS; i++) {
            tooMany.add("ws-" + i);
        }
        assertThatThrownBy(() -> store.set("tenant-a", "actor-a", tooMany))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus())
                .isEqualTo(400);
    }

    @Test
    void handlesConcurrentFirstWritesWithoutFailing() throws Exception {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "OPERATOR");

        CountDownLatch ready = new CountDownLatch(2);
        CountDownLatch start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            Callable<List<String>> first = () -> {
                ready.countDown();
                start.await(5, TimeUnit.SECONDS);
                return store.set("tenant-a", "actor-a", List.of("ws-1", "ws-2"));
            };
            Callable<List<String>> second = () -> {
                ready.countDown();
                start.await(5, TimeUnit.SECONDS);
                return store.set("tenant-a", "actor-a", List.of("ws-2", "ws-1"));
            };
            var f1 = pool.submit(first);
            var f2 = pool.submit(second);
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            f1.get(10, TimeUnit.SECONDS);
            f2.get(10, TimeUnit.SECONDS);
        }
        assertThat(store.get("tenant-a", "actor-a"))
                .isIn(List.of("ws-1", "ws-2"), List.of("ws-2", "ws-1"));
    }

    private void seedWorkspace(String tenantId, String workspaceId, String actorId, String role) {
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, display_name, workspace_generation,"
                        + " storage_id, config_ref, policy_ref, state) VALUES (?, ?, ?, 1, ?, 'cfg', 'pol', 'ACTIVE')",
                tenantId, workspaceId, workspaceId, "storage-" + workspaceId);
        grant(tenantId, workspaceId, actorId, role);
    }

    private void grant(String tenantId, String workspaceId, String actorId, String role) {
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, ?)",
                tenantId, workspaceId, actorId, role);
    }
}
