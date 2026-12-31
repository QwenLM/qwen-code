package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedOpsSnapshotStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedOpsSnapshotStore;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.web.servlet.MockMvc;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-ops-status-test;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.session-store.enabled=true",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.harness.token=ops-secret-token"
})
@AutoConfigureMockMvc
class ManagedOpsStatusControllerTest {
    private static final String OPS_PATH = "/internal/managed-ops/v1/status";
    private static final String PAYLOAD_DIGEST = "sha256:" + "a".repeat(64);

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private JdbcManagedOpsSnapshotStore snapshotStore;

    @BeforeEach
    void cleanTables() {
        jdbc.update("DELETE FROM ma_session_record");
        jdbc.update("DELETE FROM ma_session_head");
        jdbc.update("DELETE FROM ma_turn");
        jdbc.update("DELETE FROM ma_session");
    }

    @Test
    void rejectsMissingWrongOrMalformedBearerToken() throws Exception {
        mvc.perform(get(OPS_PATH))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("managed_ops_refused"));

        mvc.perform(get(OPS_PATH).header("Authorization", "Bearer wrong-token"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("managed_ops_refused"));

        mvc.perform(get(OPS_PATH).header("Authorization", "Basic ops-secret-token"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("managed_ops_refused"));
    }

    @Test
    void failsClosedWhenConfiguredHarnessTokenIsBlank() {
        ManagedAgentProperties props = new ManagedAgentProperties();
        props.getHarness().setToken("   ");
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedOpsSnapshotStore> snapProvider = mock(ObjectProvider.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<HarnessPlacementStore> placementProvider = mock(ObjectProvider.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<DataSource> dsProvider = mock(ObjectProvider.class);
        ManagedOpsStatusController controller = new ManagedOpsStatusController(
                props, snapProvider, placementProvider, dsProvider, null);

        assertThatThrownBy(() -> controller.status("Bearer "))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("refused");
    }

    @Test
    void returnsWorkloadClaimBacklogJvmAndDruidPoolSnapshot() throws Exception {
        long now = System.currentTimeMillis();
        // 2 active public sessions (1 actively placed on Harness, 1 unassigned with claim demand)
        insertSession("t1", "s-active-placed", "PUBLIC", "ACTIVE", null, null,
                "ACTIVE", "inst-1", "boot-1", 1L, null);
        insertSession("t1", "s-active-unassigned", "PUBLIC", "ACTIVE", null, null,
                "UNASSIGNED", null, null, 0L, now - 5_000L);
        // Non-active / non-public sessions excluded from active counters
        insertSession("t1", "s-deleted", "PUBLIC", "ACTIVE", now, null,
                "UNASSIGNED", null, null, 0L, null);
        insertSession("t1", "s-archived", "PUBLIC", "ARCHIVED", null, null,
                "UNASSIGNED", null, null, 0L, null);
        insertSession("t1", "s-control", "CONTROL", "ACTIVE", null, null,
                "UNASSIGNED", null, null, 0L, null);

        // 3 active turns (1 plain running, 1 action-parked, 1 harness-recovery-blocked)
        // + 1 explicit RECOVERY_BLOCKED turn + 1 COMPLETED turn
        insertTurn("t1", "s-active-placed", "turn-run", "p-run", "RUNNING", null, now);
        insertTurn("t1", "s-active-placed", "turn-parked", "p-parked", "RUNNING",
                TurnExecutionStore.HARNESS_ACTION_PARKED, now);
        insertTurn("t1", "s-active-unassigned", "turn-rec-code", "p-rec-code", "ACCEPTED",
                TurnExecutionStore.HARNESS_RECOVERY_BLOCKED, now);
        insertTurn("t1", "s-active-unassigned", "turn-rec-status", "p-rec-status",
                "RECOVERY_BLOCKED", null, now);
        insertTurn("t1", "s-active-placed", "turn-done", "p-done", "COMPLETED", null, now);
        // Recovery-blocked / active turns on deleted or archived sessions must be excluded
        insertTurn("t1", "s-deleted", "turn-deleted-rec", "p-del-rec", "RECOVERY_BLOCKED", null, now);
        insertTurn("t1", "s-archived", "turn-archived-run", "p-arch-run", "RUNNING", null, now);

        // 1 requested action on active session; decided & deleted-session actions excluded
        insertAction("t1", "s-active-placed", "act-pending", "requested", now);
        insertAction("t1", "s-active-placed", "act-decided", "decided", now);
        insertAction("t1", "s-deleted", "act-deleted", "requested", now);

        // 1 non-READY head on active session; READY & deleted-session heads excluded
        insertHead("t1", "s-active-placed", "RECOVERY_REQUIRED", now);
        insertHead("t1", "s-active-unassigned", "READY", now);
        insertHead("t1", "s-deleted", "RECOVERY_REQUIRED", now);

        ManagedOpsSnapshotStore.WorkloadSnapshot direct = snapshotStore.readWorkload();
        assertThat(direct.activeSessions()).isEqualTo(2L);
        assertThat(direct.harnessPlacedSessions()).isEqualTo(1L);
        assertThat(direct.activeTurns()).isEqualTo(3L);
        assertThat(direct.actionParkedTurns()).isEqualTo(1L);
        assertThat(direct.recoveryBlockedTurns()).isEqualTo(2L);
        assertThat(direct.pendingActions()).isEqualTo(1L);
        assertThat(direct.recoveryBlockedHeads()).isEqualTo(1L);

        mvc.perform(get(OPS_PATH).header("Authorization", "Bearer ops-secret-token"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().doesNotExist("X-Qwen-Personal-Files-Drain"))
                .andExpect(jsonPath("$.capturedAt").isString())
                .andExpect(jsonPath("$.sessions.active").value(2))
                .andExpect(jsonPath("$.sessions.harnessPlaced").value(1))
                .andExpect(jsonPath("$.turns.active").value(3))
                .andExpect(jsonPath("$.turns.actionParked").value(1))
                .andExpect(jsonPath("$.turns.recoveryBlocked").value(2))
                .andExpect(jsonPath("$.pendingActions").value(1))
                .andExpect(jsonPath("$.recoveryBlockedHeads").value(1))
                .andExpect(jsonPath("$.claimBacklog.count").value(1))
                .andExpect(jsonPath("$.claimBacklog.oldestAgeMs").isNumber())
                .andExpect(jsonPath("$.workloadUnavailable").doesNotExist())
                .andExpect(jsonPath("$.jvm.heapUsedBytes").isNumber())
                .andExpect(jsonPath("$.jvm.liveThreads").isNumber())
                .andExpect(jsonPath("$.dataSource.maxActive").isNumber());
    }

    @Test
    void degradesGracefullyWhenWorkloadQueryFailsWhileKeepingJvmAndDruidPool() {
        ManagedAgentProperties props = new ManagedAgentProperties();
        props.getHarness().setToken("ops-secret-token");
        ManagedOpsSnapshotStore failingStore = mock(ManagedOpsSnapshotStore.class);
        when(failingStore.readWorkload()).thenThrow(new RuntimeException("H2 lock timeout: secret-jdbc-url"));
        DruidDataSource druid = mock(DruidDataSource.class);
        when(druid.getActiveCount()).thenReturn(20);
        when(druid.getPoolingCount()).thenReturn(0);
        when(druid.getMaxActive()).thenReturn(20);
        when(druid.getWaitThreadCount()).thenReturn(4);
        when(druid.getConnectErrorCount()).thenReturn(2L);

        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedOpsSnapshotStore> snapProvider = mock(ObjectProvider.class);
        when(snapProvider.getIfAvailable()).thenReturn(failingStore);
        @SuppressWarnings("unchecked")
        ObjectProvider<HarnessPlacementStore> placementProvider = mock(ObjectProvider.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<DataSource> dsProvider = mock(ObjectProvider.class);
        when(dsProvider.getIfAvailable()).thenReturn(druid);

        var local = mock(ManagedLocalResourcesController.class);
        when(local.supportsPersonalFilesDrain()).thenReturn(true);
        ManagedOpsStatusController controller = new ManagedOpsStatusController(
                props, snapProvider, placementProvider, dsProvider, local);
        var response = controller.status("Bearer ops-secret-token");
        assertThat(response.getHeaders().getFirst("X-Qwen-Personal-Files-Drain")).isEqualTo("1");
        assertThat(response.getStatusCode().value()).isEqualTo(200);
        ManagedOpsStatusController.StatusResponse body = response.getBody();
        assertThat(body).isNotNull();
        assertThat(body.workloadUnavailable()).isTrue();
        assertThat(body.sessions()).isNull();
        assertThat(body.turns()).isNull();
        assertThat(body.jvm()).isNotNull();
        assertThat(body.jvm().heapUsedBytes()).isGreaterThan(0L);
        assertThat(body.dataSource()).isNotNull();
        assertThat(body.dataSource().active()).isEqualTo(20);
        assertThat(body.dataSource().waitThreads()).isEqualTo(4);
        assertThat(body.dataSource().connectErrors()).isEqualTo(2L);
    }

    @Test
    void clearsPartialWorkloadFieldsWhenClaimBacklogQueryFails() {
        ManagedAgentProperties props = new ManagedAgentProperties();
        props.getHarness().setToken("ops-secret-token");
        ManagedOpsSnapshotStore okStore = mock(ManagedOpsSnapshotStore.class);
        when(okStore.readWorkload()).thenReturn(new ManagedOpsSnapshotStore.WorkloadSnapshot(
                2L, 1L, 1L, 0L, 0L, 0L, 0L));
        HarnessPlacementStore failingPlacements = mock(HarnessPlacementStore.class);
        when(failingPlacements.demandBacklog()).thenThrow(new RuntimeException("connection lost"));

        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedOpsSnapshotStore> snapProvider = mock(ObjectProvider.class);
        when(snapProvider.getIfAvailable()).thenReturn(okStore);
        @SuppressWarnings("unchecked")
        ObjectProvider<HarnessPlacementStore> placementProvider = mock(ObjectProvider.class);
        when(placementProvider.getIfAvailable()).thenReturn(failingPlacements);
        @SuppressWarnings("unchecked")
        ObjectProvider<DataSource> dsProvider = mock(ObjectProvider.class);

        ManagedOpsStatusController controller = new ManagedOpsStatusController(
                props, snapProvider, placementProvider, dsProvider, null);
        var body = controller.status("Bearer ops-secret-token").getBody();
        assertThat(body).isNotNull();
        assertThat(body.workloadUnavailable()).isTrue();
        assertThat(body.sessions()).isNull();
        assertThat(body.turns()).isNull();
        assertThat(body.pendingActions()).isNull();
        assertThat(body.recoveryBlockedHeads()).isNull();
        assertThat(body.claimBacklog()).isNull();
        assertThat(body.jvm()).isNotNull();
    }

    @Test
    void classifiesOpsRouteStrictlyAsInternalSurface() {
        assertThat(PublicSurface.internal(new MockHttpServletRequest("GET", OPS_PATH))).isTrue();
        assertThat(PublicSurface.covers(OPS_PATH)).isFalse();
    }

    private void insertSession(
            String tenantId,
            String sessionId,
            String kind,
            String status,
            Long deletedAt,
            Long retiredAt,
            String placementState,
            String instanceId,
            String ownerBootId,
            long placementEpoch,
            Long claimRequestedAt) {
        long now = System.currentTimeMillis();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status, session_kind,"
                        + " deleted_at, retired_at, harness_placement_state, harness_instance_id,"
                        + " harness_owner_boot_id, harness_placement_epoch, harness_claim_requested_at,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tenantId,
                sessionId,
                "CONTROL".equals(kind) ? null : "agent-default",
                status,
                kind,
                deletedAt,
                retiredAt,
                placementState,
                instanceId,
                ownerBootId,
                placementEpoch,
                claimRequestedAt,
                now,
                now);
    }

    private void insertTurn(
            String tenantId,
            String sessionId,
            String turnId,
            String promptId,
            String status,
            String errorCode,
            long now) {
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, error_code, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tenantId,
                sessionId,
                turnId,
                promptId,
                "[]",
                PAYLOAD_DIGEST,
                status,
                errorCode,
                now,
                now);
    }

    private void insertAction(
            String tenantId,
            String sessionId,
            String actionId,
            String state,
            long now) {
        jdbc.update(
                "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id,"
                        + " revision, record_kind, state, action_id, action_version, options_json,"
                        + " gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, 'ACTION', ?, ?, ?, ?, ?)",
                tenantId,
                sessionId,
                "action",
                actionId,
                1L,
                state,
                actionId,
                1L,
                "{}",
                now);
    }

    private void insertHead(
            String tenantId,
            String sessionId,
            String recoveryStatus,
            long now) {
        jdbc.update(
                "INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                        + " state, writer_generation, journal_revision, committed_sequence,"
                        + " activation_epoch, recovery_status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'MANAGED_SESSION', 'ACTIVE', 1, 0, 0, 0, ?, ?, ?)",
                tenantId,
                sessionId,
                sessionId,
                recoveryStatus,
                now,
                now);
    }
}
