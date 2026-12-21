package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Verifies Thread #1: when {@code personal-worker.enabled=false}, pre-existing
 * {@code PERSONAL} workspaces (both ACTIVE and non-ACTIVE draining rows) fail
 * closed with 409 {@code workspace_unavailable} and never fall back to the
 * control-plane host's {@code local-process} provisioner.
 */
@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-disabled-fc;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.personal-worker.enabled=false",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=local-process",
            "qwen.managed-agent.runtime-broker.state-directory=/tmp/pw-disabled-broker-state",
            "qwen.managed-agent.runtime-broker.workspace-cwd=/var/tmp",
            "qwen.managed-agent.runtime-broker.node-executable=/bin/sh",
            "qwen.managed-agent.runtime-broker.worker-entry=/tmp/pw-disabled-unused-worker.js",
            "qwen.managed-agent.runtime-broker.token=disabled-broker-token",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-off",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
class PersonalWorkerDisabledFailClosedTest {
    @Autowired private PersonalWorkerWorkspaceRepository workspaceRepository;
    @Autowired private PersonalWorkerWorkspaceService workspaceService;
    @Autowired private WorkspaceRuntimeResolver runtimeResolver;
    @Autowired private WorkspaceStorageGuard storageGuard;
    @Autowired private JdbcManagedWorkspaceRegistry managedWorkspaceRegistry;
    @Autowired private EmbeddedRuntimeBroker embeddedBroker;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Test
    void preExistingPersonalWorkspaceFailsClosedWhenFeatureIsDisabled() {
        String tenant = UUID.randomUUID().toString();
        String nodeId = "pwn_disabled_" + UUID.randomUUID().toString().substring(0, 8);
        jdbc.update(
                "INSERT INTO ma_personal_worker_node (tenant_id, actor_id, node_id, display_name,"
                        + " token_hash, token_generation, state, online_state, protocol_version,"
                        + " client_version, platform, capabilities_json, allowed_roots_json,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, 'alice', ?, 'Disabled Mac', ?, 1, 'ACTIVE', 'ONLINE', 1,"
                        + " '0.31.0', 'darwin', '[\"files/1\",\"terminal/1\"]',"
                        + " '[\"/Users/alice/work\"]', 1, 1)",
                tenant,
                nodeId,
                "a".repeat(64));
        var registered =
                workspaceRepository.registerWorkspace(
                        tenant,
                        "alice",
                        nodeId,
                        "/Users/alice/work/secret-repo",
                        "secret-repo",
                        "darwin",
                        "marker-disabled",
                        null);

        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile, creator_actor_key, owner_actor_key,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, 'sess-disabled', 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1,"
                        + " ?, ?, ?, 'alice', 'alice', 1000, 1000)",
                tenant,
                registered.workspaceId(),
                registered.storageId(),
                "sha256:"
                        + PersonalWorkerTokens.sha256Hex(
                                WorkspaceExecutionProfile.CONFIG_REF
                                        + "\u0000"
                                        + WorkspaceExecutionProfile.POLICY_REF),
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF,
                WorkspaceToolProfiles.SHELL);
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence,"
                        + " projection_version, projection_due_at, gmt_modified)"
                        + " VALUES (?, 'sess-disabled', 'SESSION', '', 0, 0, 0, 1, 0, 1000)",
                tenant);

        ContextBinding binding =
                new ContextBinding(
                        tenant,
                        registered.workspaceId(),
                        1L,
                        registered.storageId(),
                        WorkspaceExecutionProfile.CONFIG_REF,
                        WorkspaceExecutionProfile.POLICY_REF,
                        1L);
        SessionRecord session =
                new SessionRecord(
                        tenant,
                        "sess-disabled",
                        "default",
                        "1",
                        null,
                        "READY",
                        "boot",
                        "epoch",
                        0L,
                        0L,
                        0L,
                        1L,
                        1L,
                        null,
                        1L,
                        binding,
                        "default",
                        WorkspaceToolProfiles.SHELL,
                        "digest",
                        0,
                        null);

        // ACTIVE personal workspace fails closed across every entry point.
        TransactionTemplate tx = new TransactionTemplate(transactionManager);
        assertThatThrownBy(
                        () ->
                                tx.execute(
                                        s ->
                                                managedWorkspaceRegistry.resolveForCreation(
                                                        tenant,
                                                        "alice",
                                                        new WorkspaceSelection(
                                                                registered.workspaceId(), "."))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(409));
        assertThat(managedWorkspaceRegistry.findReadable(tenant, "alice", registered.workspaceId())
                        .canCreateSession())
                .isFalse();
        assertThatThrownBy(() -> runtimeResolver.resolve("sess-disabled", null))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(
                        ex ->
                                assertThat(((RuntimeBrokerException) ex).getStatusCode())
                                        .isEqualTo(409));
        assertThatThrownBy(() -> workspaceService.verifyBinding(session, binding))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(
                        ex ->
                                assertThat(((RuntimeBrokerException) ex).getStatusCode())
                                        .isEqualTo(409));
        assertThatThrownBy(() -> storageGuard.verify(binding))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(
                        ex ->
                                assertThat(((RuntimeBrokerException) ex).getStatusCode())
                                        .isEqualTo(409));
        assertThat(workspaceService.isTerminalCapable(binding)).isFalse();
        assertThat(embeddedBroker.supportsWorkspaceClose(binding)).isFalse();

        // Non-ACTIVE (draining/archived) workspace is STILL recognized as PERSONAL and fails closed.
        jdbc.update(
                "UPDATE ma_workspace SET state='DRAINING' WHERE tenant_id=? AND workspace_id=?",
                tenant,
                registered.workspaceId());
        RuntimeScope scope =
                new RuntimeScope(
                        tenant,
                        registered.workspaceId(),
                        "1",
                        "/Users/alice/work/secret-repo",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        assertThat(workspaceService.isPersonalWorkspace(scope)).isTrue();
        assertThat(workspaceService.isPersonalBinding(binding)).isTrue();
        assertThatThrownBy(() -> runtimeResolver.resolve("sess-disabled", null))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(
                        ex ->
                                assertThat(((RuntimeBrokerException) ex).getStatusCode())
                                        .isEqualTo(409));
    }
}
