package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedLocalWorkspaceMembersTest {
    private static final TenantContext OWNER = new TenantContext("tenant", "admin");
    private JdbcTemplate jdbc;
    private ManagedLocalWorkspaceMembers members;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:members-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        members = new ManagedLocalWorkspaceMembers(jdbc, new DataSourceTransactionManager(source));
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES ('tenant', 's', 'LOCAL')");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant', 'w', 1, 's', 'name', 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'w', 'admin', 'OWNER'), ('tenant', 'w', 'other', 'OWNER'),"
                + " ('foreign', 'w', 'member', 'OWNER')");
    }

    @Test
    void teamSessionsArePrivateForBothRolesUntilShared() {
        members.set(OWNER, "w", "member", "OPERATOR");
        var env = new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED", "true");
        env.setActiveProfiles("managed-local");
        var store = store(env);
        String admin = create(store, "admin");
        String member = create(store, "member");
        assertThat(store.listSessions("tenant", "admin", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(admin);
        assertThat(store.listSessions("tenant", "member", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(member);

        assertThat(jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = 'tenant' AND session_id = ?",
                member)).isOne();
        assertThat(store.listSessions("tenant", "admin", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactlyInAnyOrder(admin, member);
        assertThat(create(store, "member")).isEqualTo(member);
        assertThat(store.requireSession("tenant", member).ownerOnly()).isFalse();
        members.set(OWNER, "w", "member", "NONE");
        assertThat(store.listSessions("tenant", "member", null, null, 10).sessions()).isEmpty();
    }

    @Test
    void workspacePrivacyRequiresBothLocalProfileAndTeamFlag() {
        var env = new MockEnvironment();
        env.setActiveProfiles("managed-local");
        var personal = store(env);
        assertThat(personal.requireSession("tenant", create(personal, "admin")).ownerOnly()).isFalse();
        env.setActiveProfiles("hosted");
        env.setProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED", "true");
        var hosted = store(env);
        assertThat(hosted.requireSession("tenant", create(hosted, "other")).ownerOnly()).isFalse();
    }

    private ManagedAgentStore store(MockEnvironment environment) {
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(environment);
        return VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
    }

    private String create(ManagedAgentStore store, String actor) {
        var command = SessionCreationCommand.builder().tenantId("tenant").actorId(actor)
                .idempotencyKey(actor).requestDigest("digest-" + actor).agentId("qwen-code")
                .selection(new WorkspaceSelection("w", ".")).build();
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        return tx.execute(status -> store.insertWorkspaceSessionCommand(command).sessionId());
    }

    @Test
    void changesTheRegistryGrantAndReturnsOnlyThisWorkspacesMembers() {
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var owners = List.of(Map.of("actorId", "admin", "role", "OWNER"), Map.of("actorId", "other", "role", "OWNER"));
        assertThat(members.query(OWNER, "w")).isEqualTo(owners);
        for (String role : List.of("READER", "OPERATOR", "OPERATOR", "READER")) {
            assertThat(members.set(OWNER, "w", "member", role)).containsExactly(
                    owners.getFirst(), Map.of("actorId", "member", "role", role), owners.getLast());
            assertThat(registry.accessOf("tenant", "member", "w")).isEqualTo(WorkspaceAccess.valueOf(role));
        }
        assertThat(members.set(OWNER, "w", "member", "NONE")).isEqualTo(owners);
        assertThat(members.set(OWNER, "w", "member", "NONE")).isEqualTo(owners);
        assertThat(registry.accessOf("tenant", "member", "w")).isEqualTo(WorkspaceAccess.NONE);
        assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access WHERE tenant_id = 'foreign'",
                String.class)).isEqualTo("OWNER");
    }

    @Test
    void rejectsOwnerChangesAndConcealsInaccessibleWorkspaces() {
        for (String actor : List.of("admin", "other")) {
            for (String role : List.of("NONE", "READER", "OPERATOR")) {
                assertThatThrownBy(() -> members.set(OWNER, "w", actor, role))
                        .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(403));
            }
        }
        for (String role : List.of("OWNER", "reader", "")) {
            assertThatThrownBy(() -> members.set(OWNER, "w", "member", role))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
        }
        assertThatThrownBy(() -> members.set(OWNER, "w", "admin ", "NONE"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(members.query(OWNER, "w")).hasSize(2);
        denied(new TenantContext("foreign", "member"), "w");
        denied(OWNER, "missing");
        var member = new TenantContext("tenant", "member");
        denied(member, "w");
        for (String role : List.of("READER", "OPERATOR")) {
            members.set(OWNER, "w", "member", role);
            denied(member, "w");
        }
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'");
        denied(OWNER, "w");
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE'");
        jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL'");
        denied(OWNER, "w");
    }

    private void denied(TenantContext caller, String workspace) {
        assertThatThrownBy(() -> members.query(caller, workspace))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> members.set(caller, workspace, "target", "READER"))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
    }

    @Test
    void serializesConcurrentFirstGrants() throws Exception {
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var writes = List.of("READER", "OPERATOR").stream().map(role -> executor.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                assertThat(members.set(OWNER, "w", "member", role))
                        .contains(Map.of("actorId", "member", "role", role));
                return role;
            })).toList();
            for (var write : writes) {
                write.get(10, TimeUnit.SECONDS);
            }
        }
        assertThat(members.query(OWNER, "w")).hasSize(3);
    }
}
