package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@SpringBootTest(
        properties = {
            "spring.datasource.url=jdbc:h2:mem:caller-session-id;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false"
        })
class ManagedCallerSessionIdTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    @Qualifier("managedAgentTransactionManager")
    @Autowired private PlatformTransactionManager manager;

    @Test
    void theSuppliedIdIsTheSessionIdOfEveryLaterRead() {
        String tenant = workspace();
        String id = UUID.randomUUID().toString();
        var service = service();

        var created = create(service, tenant, "key", id);

        assertThat(created.sessionId()).isEqualTo(id);
        assertThat(created.replayed()).isFalse();
        assertThat(service.getPublicSession(tenant, "actor", id).id()).isEqualTo(id);
        assertThat(service.publicEvents(tenant, "actor", id, 0, 100).data())
                .first()
                .satisfies(event -> {
                    assertThat(event.type()).isEqualTo("session.created");
                    assertThat(event.sessionId()).isEqualTo(id);
                });
        assertThat(create(service, tenant, "omitted", null).sessionId())
                .isNotEqualTo(id)
                .matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    }

    @Test
    void theIdempotencyKeyReplaysOnlyTheSameRequestedId() {
        String tenant = workspace();
        String id = UUID.randomUUID().toString();
        var service = service();
        create(service, tenant, "key", id);
        create(service, tenant, "generated", null);

        var replay = create(service, tenant, "key", id);

        assertThat(replay.replayed()).isTrue();
        assertThat(replay.sessionId()).isEqualTo(id);
        for (var changed : new String[] {UUID.randomUUID().toString(), null}) {
            assertConflict(() -> create(service, tenant, "key", changed), "idempotency_conflict");
        }
        assertConflict(() -> create(service, tenant, "generated", UUID.randomUUID().toString()),
                "idempotency_conflict");
        assertThat(sessions(tenant)).isEqualTo(2);
    }

    @Test
    void anIdClaimedInAnyTenantConflictsAndKeepsTheExistingSession() {
        String tenant = workspace();
        String other = workspace();
        String id = UUID.randomUUID().toString();
        var service = service();
        create(service, tenant, "key", id);

        assertConflict(() -> create(service, tenant, "another-key", id), "session_id_conflict");
        assertConflict(() -> create(service, other, "key", id), "session_id_conflict");

        assertThat(jdbc.queryForList("SELECT tenant_id FROM ma_session WHERE session_id = ?", String.class, id))
                .containsExactly(tenant);
        assertThat(sessions(other)).isZero();
        assertThat(create(service, tenant, "key", id).replayed()).isTrue();
    }

    @Test
    void concurrentClaimsInOneTenantAdmitExactlyOneSession() throws Exception {
        String tenant = workspace();
        String id = UUID.randomUUID().toString();
        List<String> workspaces = IntStream.range(0, 4).mapToObj(index -> addWorkspace(tenant, "ws-" + index))
                .toList();
        var service = service();
        var start = new CountDownLatch(1);
        int admitted = 0;
        try (var pool = Executors.newFixedThreadPool(workspaces.size())) {
            var results = workspaces.stream().map(workspace -> pool.submit(() -> {
                start.await();
                return create(service, tenant, workspace, "key-" + workspace, id);
            })).toList();
            start.countDown();
            for (var result : results) {
                try {
                    assertThat(result.get(60, TimeUnit.SECONDS).sessionId()).isEqualTo(id);
                    admitted++;
                } catch (ExecutionException failure) {
                    // A deadlock victim also loses the claim; only a second admission would be a defect.
                    assertThat(failure.getCause()).satisfiesAnyOf(
                            cause -> assertThat(cause).isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode()).isEqualTo("session_id_conflict")),
                            cause -> assertThat(cause).isInstanceOf(PessimisticLockingFailureException.class));
                }
            }
        }
        assertThat(admitted).isOne();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE session_id = ?", Integer.class, id))
                .isOne();
    }

    @Test
    void aDuplicateKeyWithoutThisKeysReceiptIsTheRequestedId() {
        var store = mock(AgentStateStore.class);
        when(store.insertWorkspaceSessionCommand(any())).thenThrow(new DuplicateKeyException("duplicate"));
        when(store.findWorkspaceCreateReplay(eq("tenant"), eq("actor"), eq("key"), anyString()))
                .thenReturn(Optional.empty(), Optional.empty(), Optional.empty(),
                        Optional.of(new Admission("session", null, true, false)));
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                mock(HarnessConnector.class), mock(JdbcManagedWorkspaceRegistry.class), new SdkHarnessRules());
        String id = UUID.randomUUID().toString();

        assertConflict(() -> create(service, id), "session_id_conflict");
        assertThat(create(service, id).replayed()).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "", "not-a-uuid", "00000000-0000-0000-0000-000000000000",
        "0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b", "6F9619FF-8B86-4011-B42D-00C04FC964FF",
        "6f9619ff-8b86-4011-c42d-00c04fc964ff", "{6f9619ff-8b86-4011-b42d-00c04fc964ff}",
        "6f9619ff8b864011b42d00c04fc964ff"
    })
    void invalidIdsAreRefusedBeforeAdmission(String id) {
        String tenant = workspace();

        assertThatThrownBy(() -> create(service(), tenant, "key", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_session_id");
                });
        assertThat(sessions(tenant)).isZero();
    }

    private static void assertConflict(Runnable creation, String code) {
        assertThatThrownBy(creation::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo(code);
        });
    }

    private int sessions(String tenant) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?", Integer.class, tenant);
    }

    private String workspace() {
        String tenant = UUID.randomUUID().toString();
        addWorkspace(tenant, "ws");
        return tenant;
    }

    private String addWorkspace(String tenant, String workspace) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?,"
                + " 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')", tenant, workspace);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES"
                + " (?, ?, ?, 'OWNER')", tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
        return workspace;
    }

    private ManagedAgentService service() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, properties, new SdkHarnessRules(), definitions, null);
        return new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                mock(HarnessConnector.class), registry, new SdkHarnessRules());
    }

    private static CommandAdmission create(ManagedAgentService service, String id) {
        return service.createWorkspaceSession("tenant", "actor", "key", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, List.of(), null, null, null, null, null, null, id);
    }

    private CommandAdmission create(ManagedAgentService service, String tenant, String key, String id) {
        return create(service, tenant, "ws", key, id);
    }

    private CommandAdmission create(ManagedAgentService service, String tenant, String workspace, String key,
            String id) {
        return new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(tenant, "actor",
                key, "qwen-code", null, null, null, List.of(), new WorkspaceSelection(workspace, "."), null, null,
                List.of(), null, null, null, null, null, null, id));
    }
}
