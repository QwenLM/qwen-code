package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;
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

    @Test
    void filtersReadableWorkspacesAcrossBatchBoundaries() {
        List<String> ids = new ArrayList<>();
        for (int index = 0; index < 250; index++) {
            String id = "ws-batch-" + index;
            seedWorkspace("tenant-a", id, "actor-a", "READER");
            ids.add(id);
        }
        // The first ID of the second 200-ID readable batch: a per-batch reset
        // or a broken offset would truncate or resurrect it.
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE tenant_id = ? AND workspace_id = ?",
                "tenant-a", "ws-batch-200");
        List<String> expected = new ArrayList<>(ids);
        expected.remove("ws-batch-200");

        assertThat(store.set("tenant-a", "actor-a", ids)).containsExactlyElementsOf(expected);
        assertThat(store.get("tenant-a", "actor-a")).containsExactlyElementsOf(expected);
    }

    @Test
    void readingFiltersRemovedWorkspacesWithoutRewritingTheSavedOrder() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "OPERATOR");
        seedWorkspace("tenant-a", "ws-3", "actor-a", "OPERATOR");
        store.set("tenant-a", "actor-a", List.of("ws-3", "ws-2", "ws-1"));

        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE tenant_id = ? AND workspace_id = ?",
                "tenant-a", "ws-2");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-3", "ws-1");
        // A read filters for the caller only; the stored order keeps the ID, so
        // restoring the Workspace before the next save restores its rank.
        assertThat(jdbc.queryForObject(
                "SELECT workspace_ids_json FROM ma_actor_workspace_order WHERE tenant_id = ? AND actor_key = ?",
                String.class, "tenant-a", "actor-a"))
                .isEqualTo("[\"ws-3\",\"ws-2\",\"ws-1\"]");

        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE' WHERE tenant_id = ? AND workspace_id = ?",
                "tenant-a", "ws-2");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-3", "ws-2", "ws-1");
    }

    @Test
    void sanitizesCorruptOrInvalidStoredOrdersOnRead() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        jdbc.update("INSERT INTO ma_actor_workspace_order"
                + " (tenant_id, actor_key, workspace_ids_json, gmt_create, gmt_modified)"
                + " VALUES ('tenant-a', 'actor-a', '[]', 1, 1)");
        String update = "UPDATE ma_actor_workspace_order SET workspace_ids_json = ?"
                + " WHERE tenant_id = 'tenant-a' AND actor_key = 'actor-a'";

        jdbc.update(update, "{not-json");
        assertThat(store.get("tenant-a", "actor-a")).isEmpty();

        jdbc.update(update, "   ");
        assertThat(store.get("tenant-a", "actor-a")).isEmpty();

        String oversized = "w".repeat(ManagedWorkspaceOrderStore.MAX_WORKSPACE_ID_LENGTH + 1);
        jdbc.update(update, "[\"ws-1\",null,\"\",\" ws-1\",\"" + oversized + "\",\"ws-1\"]");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");
    }

    @Test
    void rejectsAMalformedActorAsAnInvalidRequest() {
        for (String actorId : List.of("a".repeat(37), "actor-a ")) {
            assertThatThrownBy(() -> store.get("tenant-a", actorId))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(e -> ((ManagedAgentException) e).getStatus(),
                            e -> ((ManagedAgentException) e).getCode())
                    .containsExactly(400, "invalid_request");
        }
    }

    @Test
    void acceptsTheExactWorkspaceIdLengthAndCountBoundaries() {
        String longest = "w".repeat(ManagedWorkspaceOrderStore.MAX_WORKSPACE_ID_LENGTH);
        seedWorkspace("tenant-a", longest, "actor-a", "READER");
        assertThat(store.set("tenant-a", "actor-a", List.of(longest))).containsExactly(longest);

        List<String> full = new ArrayList<>();
        for (int index = 0; index < ManagedWorkspaceOrderStore.MAX_WORKSPACE_IDS; index++) {
            full.add("ws-unknown-" + index);
        }
        assertThat(store.set("tenant-a", "actor-a", full)).isEmpty();
    }

    @Test
    void reportsAConflictWhenEveryInsertLosesTheFirstWriteRace() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        var losingRace = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("INSERT INTO ma_actor_workspace_order")) {
                    throw new DuplicateKeyException("another writer inserted first");
                }
                return 0;
            }
        };
        var racing = new ManagedWorkspaceOrderStore(losingRace, new JdbcManagedWorkspaceRegistry(losingRace));

        assertThatThrownBy(() -> racing.set("tenant-a", "actor-a", List.of("ws-1")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(),
                        e -> ((ManagedAgentException) e).getCode())
                .containsExactly(409, "workspace_order_conflict");
    }

    @Test
    void winsTheFirstWriteRaceOnTheRetryUpdate() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "READER");
        var updates = new int[] {0};
        var recoveringRace = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("INSERT INTO ma_actor_workspace_order")) {
                    // Let another writer insert a different order first, then report the lost race.
                    super.update(sql, "tenant-a", "actor-a", "[\"ws-2\"]", arguments[3], arguments[4]);
                    throw new DuplicateKeyException("another writer inserted first");
                }
                if (sql.startsWith("UPDATE ma_actor_workspace_order") && updates[0]++ == 0) {
                    return 0;
                }
                return super.update(sql, arguments);
            }
        };
        var racing = new ManagedWorkspaceOrderStore(recoveringRace, new JdbcManagedWorkspaceRegistry(recoveringRace));

        assertThat(racing.set("tenant-a", "actor-a", List.of("ws-1"))).containsExactly("ws-1");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");
    }

    @Test
    void doesNotSilentlyDropFirstWriteWhenAnotherWriterInsertsDifferentOrder() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "READER");
        var firstUpdate = new boolean[] {true};
        var racingBetweenUpdateAndCheck = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("UPDATE ma_actor_workspace_order") && firstUpdate[0]) {
                    firstUpdate[0] = false;
                    // Simulate another writer inserting ["ws-2"] right after caller's UPDATE sees 0 rows.
                    store.set("tenant-a", "actor-a", List.of("ws-2"));
                    return 0;
                }
                return super.update(sql, arguments);
            }
        };
        var racing = new ManagedWorkspaceOrderStore(racingBetweenUpdateAndCheck,
                new JdbcManagedWorkspaceRegistry(racingBetweenUpdateAndCheck));

        assertThat(racing.set("tenant-a", "actor-a", List.of("ws-1"))).containsExactly("ws-1");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");
    }

    @Test
    void acceptsAnIdenticalRewriteWhenTheDriverReportsAffectedRows() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "READER");
        store.set("tenant-a", "actor-a", List.of("ws-1"));
        var inserts = new int[] {0};
        var affectedRows = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("UPDATE ma_actor_workspace_order")) {
                    // useAffectedRows=true reports unchanged rows as zero.
                    return 0;
                }
                if (sql.startsWith("INSERT INTO ma_actor_workspace_order")) {
                    inserts[0]++;
                }
                return super.update(sql, arguments);
            }
        };
        var rerun = new ManagedWorkspaceOrderStore(affectedRows,
                new JdbcManagedWorkspaceRegistry(affectedRows));

        assertThat(rerun.set("tenant-a", "actor-a", List.of("ws-1"))).containsExactly("ws-1");
        assertThat(inserts[0]).isZero();

        // A different payload whose UPDATE reports zero must not silently return 200.
        assertThatThrownBy(() -> rerun.set("tenant-a", "actor-a", List.of("ws-2")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(),
                        e -> ((ManagedAgentException) e).getCode())
                .containsExactly(409, "workspace_order_conflict");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");
    }

    @Test
    void reportsConflictWhenTheRetryFindsTheRowRemoved() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        seedWorkspace("tenant-a", "ws-2", "actor-a", "READER");
        store.set("tenant-a", "actor-a", List.of("ws-2"));
        jdbc.update("DELETE FROM ma_actor_workspace_order"
                + " WHERE tenant_id = ? AND actor_key = ?", "tenant-a", "actor-a");
        var race = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("INSERT INTO ma_actor_workspace_order")) {
                    // A racing save inserts, then a removal deletes before this retry.
                    super.update(sql, arguments);
                    super.update("DELETE FROM ma_actor_workspace_order"
                            + " WHERE tenant_id = ? AND actor_key = ?", "tenant-a", "actor-a");
                    throw new DuplicateKeyException("row removed during the write");
                }
                return super.update(sql, arguments);
            }
        };
        var racing = new ManagedWorkspaceOrderStore(race,
                new JdbcManagedWorkspaceRegistry(race));

        assertThatThrownBy(() -> racing.set("tenant-a", "actor-a", List.of("ws-1")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getStatus(),
                        e -> ((ManagedAgentException) e).getCode())
                .containsExactly(409, "workspace_order_conflict");
        assertThat(store.get("tenant-a", "actor-a")).isEmpty();
    }

    @Test
    void acceptsTheRetryWhenTheRacedRowAlreadyHoldsThisPayload() {
        seedWorkspace("tenant-a", "ws-1", "actor-a", "READER");
        var race = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith("UPDATE ma_actor_workspace_order")) {
                    // useAffectedRows=true: an identical rewrite reports zero.
                    return 0;
                }
                if (sql.startsWith("INSERT INTO ma_actor_workspace_order")) {
                    // Another writer landed the same payload first; the unique key still rejects this insert.
                    super.update(sql, arguments);
                    throw new DuplicateKeyException("identical payload already stored");
                }
                return super.update(sql, arguments);
            }
        };
        var racing = new ManagedWorkspaceOrderStore(race,
                new JdbcManagedWorkspaceRegistry(race));

        // The retry compares the payload, so an identical raced row is success, not 409.
        assertThat(racing.set("tenant-a", "actor-a", List.of("ws-1"))).containsExactly("ws-1");
        assertThat(store.get("tenant-a", "actor-a")).containsExactly("ws-1");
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
