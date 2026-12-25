package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertThrows;

class ManagedExtensionAgentLaunchTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final SessionRecord parent = new SessionRecord("tenant", "parent", "agent", null, "Parent", "ACTIVE",
            null, null, 0, 0, 0, 0, 0, null, 0, new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
            "yolo", WorkspaceToolProfiles.SHELL);
    private JdbcTemplate jdbc;
    private ObjectNode owner;

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:extension-agent-owner-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        String capability = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", capability, "session");
        String request = RuntimeRequestKeys.requestKey(new RuntimeProvisionRequest(scope, "parent"));
        jdbc.update("INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id, workspace_generation,"
                + " canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind, storage_id,"
                + " last_generation, active_binding_id) VALUES (?, 'tenant', 'workspace', '1', '/workspace', ?,"
                + " 'session', 'parent', 'local-process', 'storage', 1, 'binding')", request, capability);
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, runtime_instance_id, runtime_lease_id,"
                + " attestation_generation, is_drain_requested, operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, 'tenant', 'workspace', '1', '/workspace', ?, 'session', 'parent',"
                + " 'local-process', 'storage', 1, 'READY', 'worker', 'lease', 1, FALSE, 0, 1, 0)",
                request, RuntimeRequestKeys.scopeKey(scope), capability);
        owner = JSON.createObjectNode().put("executionMode", "developer-process-group");
        owner.putObject("runtime").put("bindingId", "binding").put("generation", "1").put("workspaceGeneration", "1");
    }

    @Test
    void onlyTheOriginalReadyParentOwnerCanLaunchFromTheActivePackageSnapshot() {
        verify();
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id='replacement'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id='binding'");
        jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested=TRUE");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested=FALSE, runtime_generation=2");
        jdbc.update("UPDATE ma_runtime_slot SET last_generation=2");
        assertThrows(ManagedAgentException.class, this::verify);
    }

    @Test
    void rejectsAnotherHarnessStorageOrExecutionProfileWithoutBorrowingItsOwner() {
        jdbc.update("UPDATE ma_runtime_binding SET isolation_key='child'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET isolation_key='parent', storage_id='other-storage'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET storage_id='storage', capability_digest=?", WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET capability_digest=?", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        owner.put("executionMode", "linux-cgroup");
        assertThrows(ManagedAgentException.class, this::verify);
        owner.put("executionMode", "developer-process-group");
        ((ObjectNode) owner.get("runtime")).put("workspaceGeneration", "2");
        assertThrows(ManagedAgentException.class, this::verify);
    }

    @Test
    void externalPackageNeedsSharedIsolationAndTheOriginalParentMemberInTheSameScope() {
        jdbc.update("UPDATE ma_runtime_binding SET provisioner_kind='external-workspace'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET isolation_class='workspace', isolation_key=NULL");
        jdbc.update("UPDATE ma_runtime_slot SET provisioner_kind='external-workspace', isolation_class='workspace', isolation_key=NULL");
        owner.put("runtimeSessionId", "original");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,workspace_generation,canonical_cwd,"
                + " capability_digest,isolation_class,harness_session_id,turn_kind,binding_id,runtime_generation,session_state,record_version,last_active_at)"
                + " SELECT scope_id,'original',tenant_id,workspace_id,workspace_generation,canonical_cwd,capability_digest,isolation_class,"
                + " 'parent','bootstrap',binding_id,runtime_generation,'RELEASED',1,0 FROM ma_runtime_binding");
        assertThrows(ManagedAgentException.class, this::verify);
        ManagedReceipts.insertCreation(jdbc, "tenant", "actor".getBytes(java.nio.charset.StandardCharsets.UTF_8), "root-creation",
                "root-digest", "parent", null, 0);
        jdbc.update("UPDATE ma_request_receipt SET operation=? WHERE session_id='parent'",
                com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore.EXTERNAL_PACKAGE_SESSION_CREATION);
        verify();
        jdbc.update("UPDATE ma_runtime_session SET canonical_cwd='/elsewhere'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_session SET canonical_cwd='/workspace', runtime_generation=2");
        assertThrows(ManagedAgentException.class, this::verify);
    }

    private void verify() {
        ManagedExtensionAgentLaunch.requireRuntimeOwner(jdbc, parent, owner);
    }
}
