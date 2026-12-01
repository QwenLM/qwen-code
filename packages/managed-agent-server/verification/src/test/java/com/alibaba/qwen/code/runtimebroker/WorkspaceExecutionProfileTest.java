package com.alibaba.qwen.code.runtimebroker;

import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class WorkspaceExecutionProfileTest {
    @Test
    void admitsOnlySessionIsolation() {
        assertTrue(WorkspaceExecutionProfile.admitsIsolationClass("session"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass("workspace"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass("Session"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass(null));
    }

    @Test
    void terminalDigestIsTheCanonicalCapabilityHash() {
        assertEquals("sha256:" + DigestUtils.sha256Hex(
                        "managed-workspace-execution/2;web-terminal/1"
                                .getBytes(StandardCharsets.UTF_8)),
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST);
    }

    @Test
    void externalShellDigestIsTheCanonicalCapabilityHash() {
        assertEquals("sha256:" + DigestUtils.sha256Hex(
                        WorkspaceExecutionProfile.EXTERNAL_SHELL_PROFILE
                                .getBytes(StandardCharsets.UTF_8)),
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST);
    }

    @Test
    void terminalDigestIsAMeasuredWorkspaceCapability() {
        assertTrue(WorkspaceExecutionProfile.admitsCapabilityDigest(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST));
        assertTrue(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST));
        assertTrue(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST));
        assertFalse(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.CAPABILITY_DIGEST));
        assertFalse(WorkspaceExecutionProfile.isMeasured(null));
        assertFalse(WorkspaceExecutionProfile.admitsCapabilityDigest(null));
    }

    @Test
    void usesExternalBrokerPullCoversExternalShellAndExtensionExecution() {
        var externalShell = new RuntimeProvisionRequest(
                new RuntimeScope("tenant", "ws", "1", "/workspace",
                        WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session"),
                "session-a", "external-workspace", "ws");
        var sharedExtensions = new RuntimeProvisionRequest(
                new RuntimeScope("tenant", "ws", "1", "/workspace",
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace"),
                null, "external-workspace", "ws");
        var sessionExtensions = new RuntimeProvisionRequest(
                new RuntimeScope("tenant", "ws", "1", "/workspace",
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session"),
                "session-a", "external-workspace", "ws");
        var externalFiles = new RuntimeProvisionRequest(
                new RuntimeScope("tenant", "ws", "1", "/workspace",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"),
                null, "external-workspace", "ws");
        var localExtensions = new RuntimeProvisionRequest(
                new RuntimeScope("tenant", "ws", "1", "/workspace",
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session"),
                "session-a", "local-process", "ws");

        assertTrue(WorkspaceExecutionProfile.usesExternalBrokerPull(externalShell));
        assertTrue(WorkspaceExecutionProfile.usesExternalBrokerPull(sharedExtensions));
        assertTrue(WorkspaceExecutionProfile.usesExternalBrokerPull(sessionExtensions));
        assertFalse(WorkspaceExecutionProfile.usesExternalBrokerPull(externalFiles));
        assertFalse(WorkspaceExecutionProfile.usesExternalBrokerPull(localExtensions));
        assertFalse(WorkspaceExecutionProfile.usesExternalBrokerPull(null));
    }
}
