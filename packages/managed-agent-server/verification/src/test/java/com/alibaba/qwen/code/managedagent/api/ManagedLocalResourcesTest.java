package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalResources;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.env.MockEnvironment;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedLocalResourcesTest {
    @Test
    void refusesUnauthenticatedAndUnscopedRequestsAndNeverReleasesUnknownWorkers() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setToken("secret");
        var controller = new ManagedLocalResourcesController(settings, null, null, "tenant");
        Map<String, Object> body = Map.of("ids", List.of("old:1", "missing"));
        assertThatThrownBy(() -> controller.inventory(null)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.release("Bearer wrong", body)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> controller.release("Bearer secret", Map.of("ids", List.of("a:1", "a:1"))))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> new ManagedLocalResourcesController(settings, null, null, "").inventory("Bearer secret"))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(controller.release("Bearer secret", body).getBody()).containsEntry("results", List.of(
                Map.of("id", "old:1", "released", false), Map.of("id", "missing", "released", false)));
    }

    @Test
    void personalDrainRequiresInternalAuthenticationAndTheExactLeaseTuple() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setToken("secret");
        var broker = mock(RuntimeBrokerService.class);
        var controller = new ManagedLocalResourcesController(settings, null, broker, "tenant");
        Map<String, Object> body = Map.of("storageId", "store", "leaseId", "lease", "runtimeInstanceId", "runtime");
        assertThat(controller.supportsPersonalFilesDrain()).isTrue();
        assertThat(new ManagedLocalResourcesController(settings, null, null, "tenant").supportsPersonalFilesDrain()).isFalse();
        assertThat(new ManagedLocalResourcesController(settings, null, broker, " ").supportsPersonalFilesDrain()).isFalse();
        assertThatThrownBy(() -> controller.drainPersonalFiles(null, body)).isInstanceOf(ManagedAgentException.class);
        for (String key : body.keySet()) {
            var invalid = new HashMap<>(body);
            invalid.put(key, " ");
            assertThatThrownBy(() -> controller.drainPersonalFiles("Bearer secret", invalid))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(400));
        }
        assertThatThrownBy(() -> controller.drainPersonalFiles("Bearer secret", Map.of("leaseId", "lease")))
                .isInstanceOf(ManagedAgentException.class);
        var fenced = new RuntimeBrokerException(503, "runtime_close_claim_pending", "Drain completion was fenced", true);
        when(broker.drainPersonalFiles("tenant", "store", "lease", "runtime"))
                .thenReturn(CompletableFuture.completedFuture(false))
                .thenReturn(CompletableFuture.completedFuture(true))
                .thenReturn(CompletableFuture.failedFuture(fenced));
        assertThat(controller.drainPersonalFiles("Bearer secret", body).getBody()).containsEntry("released", false);
        assertThat(controller.drainPersonalFiles("Bearer secret", body).getBody()).containsEntry("released", true);
        assertThatThrownBy(() -> controller.drainPersonalFiles("Bearer secret", body)).isSameAs(fenced);
    }

    @Test
    void externalIdleResourcesAreIndividualOnly() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setToken("secret");
        var broker = mock(RuntimeBrokerService.class);
        var resources = mock(ManagedLocalResources.class);
        Map<String, Object> item = new java.util.HashMap<>(Map.of("id", "ext:1", "state", "unknown", "external", true));
        when(resources.inventory(org.mockito.ArgumentMatchers.eq("tenant"), org.mockito.ArgumentMatchers.any()))
                .thenReturn(List.of(item));
        when(broker.isIdleBinding("tenant", "ext", 1)).thenReturn(true);
        var controller = new ManagedLocalResourcesController(settings, resources, broker, "tenant");
        controller.inventory("Bearer secret");
        assertThat(item).containsEntry("canReleaseExternal", true).containsEntry("state", "unknown");
        assertThatThrownBy(() -> controller.release("Bearer secret", Map.of("ids", List.of("external/ext:1", "other:1"))))
                .isInstanceOf(ManagedAgentException.class);
        verify(broker, never()).releaseIdleBinding("tenant", "ext", 1);
    }

    @Test
    void returnsCompletedResultsAndStopsSubmittingDrainsAfterTimeout() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setToken("secret");
        var broker = mock(RuntimeBrokerService.class);
        var controller = new ManagedLocalResourcesController(settings, null, broker, "tenant");
        when(broker.releaseIdleBinding("tenant", "first", 1)).thenReturn(CompletableFuture.completedFuture(true));
        var slow = new CompletableFuture<Boolean>() {
            @Override
            public Boolean get(long timeout, TimeUnit unit) throws TimeoutException {
                assertThat(unit.toSeconds(timeout)).isBetween(1L, 50L);
                throw new TimeoutException();
            }
        };
        when(broker.releaseIdleBinding("tenant", "slow", 2)).thenReturn(slow.orTimeout(5, TimeUnit.SECONDS));
        var response = controller.release("Bearer secret", Map.of("ids", List.of("first:1", "slow:2", "later:3")));
        assertThat(response.getBody()).containsEntry("results", List.of(Map.of("id", "first:1", "released", true)));
        assertThat(slow.isCancelled()).isFalse();
        verify(broker, never()).releaseIdleBinding("tenant", "later", 3);
    }

    @Test
    void returnsAllTenantBindingsWithDistinctSessionsAndNoPrivateHandles() throws Exception {
        var jdbc = new JdbcTemplate(new DriverManagerDataSource(
                "jdbc:h2:mem:localresources;MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", ""));
        jdbc.execute("CREATE TABLE ma_runtime_binding (tenant_id VARCHAR, binding_id VARCHAR, runtime_generation INT,"
                + " workspace_id VARCHAR, binding_state VARCHAR, last_active_at BIGINT, provision_request_id VARCHAR,"
                + " provisioner_kind VARCHAR, resource_handle_json VARCHAR)");
        jdbc.execute("CREATE TABLE ma_workspace (tenant_id VARCHAR, workspace_id VARCHAR, display_name VARCHAR)");
        jdbc.execute("CREATE TABLE ma_runtime_session (tenant_id VARCHAR, binding_id VARCHAR, runtime_generation INT,"
                + " workspace_id VARCHAR, harness_session_id VARCHAR, last_active_at BIGINT)");
        jdbc.execute("CREATE TABLE ma_session (tenant_id VARCHAR, workspace_id VARCHAR, session_id VARCHAR,"
                + " title VARCHAR, session_kind VARCHAR, deleted_at BIGINT, retired_at BIGINT, owner_only INT,"
                + " owner_actor_key VARCHAR)");
        jdbc.execute("CREATE TABLE ma_turn (tenant_id VARCHAR, session_id VARCHAR, status VARCHAR)");
        jdbc.update("INSERT INTO ma_workspace VALUES ('t','w','Work')");
        jdbc.update("INSERT INTO ma_runtime_binding VALUES ('other','foreign',1,'w','READY',1,NULL,NULL,NULL)");
        for (int i = 0; i < 55; i++) {
            jdbc.update("INSERT INTO ma_runtime_binding VALUES ('t',?,1,'w',?,1,'req','local-process','private')",
                    "b" + i, i == 1 ? "RELEASED" : "READY");
        }
        for (String session : List.of("a", "b")) {
            jdbc.update("INSERT INTO ma_session VALUES ('t','w',?,?,'PUBLIC',NULL,NULL,0,NULL)", session, session);
            jdbc.update("INSERT INTO ma_runtime_session VALUES ('t','b0',1,'w',?,1000)", session);
        }
        jdbc.execute("ALTER TABLE ma_runtime_binding ADD isolation_class VARCHAR");
        jdbc.execute("ALTER TABLE ma_runtime_binding ADD isolation_key VARCHAR");
        jdbc.update("UPDATE ma_runtime_binding SET isolation_class='session', isolation_key='a' WHERE binding_id='b10'");
        jdbc.update("INSERT INTO ma_runtime_session VALUES ('t','b0',1,'w','a',2000)");
        jdbc.update("INSERT INTO ma_turn VALUES ('t','b','RUNNING')");
        String actor = new ClassPathResource("managed-local/actor-id.txt").getContentAsString(StandardCharsets.UTF_8).strip();
        jdbc.update("UPDATE ma_session SET owner_only=1, owner_actor_key=? WHERE session_id='a'", actor);
        jdbc.update("INSERT INTO ma_session VALUES ('t','w','hidden','foreign','PUBLIC',NULL,NULL,1,'other')");
        jdbc.update("INSERT INTO ma_runtime_session VALUES ('t','b0',1,'w','hidden',1000)");
        var settings = new ManagedAgentProperties();
        var items = new ManagedLocalResources(jdbc, settings).inventory("t", (request, handle) -> 123L);
        assertThat(items).hasSize(55);
        assertThat(items.getFirst()).containsEntry("id", "b0:1").containsEntry("state", "busy")
                .containsEntry("pid", 123L).containsEntry("workspaceName", "Work")
                .containsEntry("lastActiveAt", "1970-01-01T00:00:02Z")
                .containsEntry("sessions", List.of(Map.of("id", "a", "title", "a"), Map.of("id", "b", "title", "b")));
        assertThat(items.get(1)).containsEntry("state", "retired").doesNotContainKey("pid");
        assertThat(items.get(2)).containsEntry("state", "unknown")
                .containsEntry("sessions", List.of(Map.of("id", "a", "title", "a")));
        assertThat(items.toString()).doesNotContain("private", "foreign");

        var env = new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED", "true")
                .withProperty("QWEN_MANAGED_AGENT_LOCAL_ADMIN_ACTOR_ID", "team-admin");
        env.setActiveProfiles("managed-local");
        settings.setEnvironment(env);
        jdbc.update("UPDATE ma_session SET owner_only=1, owner_actor_key='team-admin' WHERE session_id='b'");
        var team = new ManagedLocalResources(jdbc, settings).inventory("t", (request, handle) -> 123L);
        assertThat(team.getFirst()).containsEntry("sessions", List.of(Map.of("id", "b", "title", "b")))
                .containsEntry("state", "busy");
        assertThat(team.get(2)).containsEntry("sessions", List.of());
    }
}
