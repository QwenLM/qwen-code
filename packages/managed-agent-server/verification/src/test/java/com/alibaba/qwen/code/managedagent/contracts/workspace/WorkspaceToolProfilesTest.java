package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class WorkspaceToolProfilesTest {
    @Test
    void onlyTheAskingProfilesPublishTheModesThatPrompt() {
        for (String profile : new String[] {WorkspaceToolProfiles.SHELL,
                WorkspaceToolProfiles.SHELL_V3, WorkspaceToolProfiles.SHELL_V4,
                WorkspaceToolProfiles.EXTERNAL_SHELL}) {
            assertThat(WorkspaceToolProfiles.approvalModes(profile))
                    .containsExactly("default", "auto-edit");
        }
        assertThat(WorkspaceToolProfiles.approvalModes(WorkspaceToolProfiles.FILES))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.approvalModes(WorkspaceToolProfiles.EXTERNAL_FILES))
                .containsExactly("default", "auto-edit", "yolo");
    }

    @Test
    void theStoredModeGateAdmitsAllSupportedExecutionModesOnBothExternalLanes() {
        for (String mode : new String[] {"default", "auto-edit", "auto", "yolo"}) {
            assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                    WorkspaceToolProfiles.EXTERNAL_SHELL, mode)).isTrue();
            assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                    WorkspaceToolProfiles.EXTERNAL_FILES, mode)).isTrue();
        }
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                WorkspaceToolProfiles.EXTERNAL_SHELL, "bogus")).isFalse();
    }

    @Test
    void creationAndSessionApprovalModesShareOneConsistentContract() {
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.SHELL, false, "default", false))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.SHELL, false, "default", true))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, false, "default", false))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, false, "default", true))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.FILES, false, "auto-edit", false))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.SHELL, true, "auto-edit", true))
                .containsExactly("auto-edit");

        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, true, false))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, false, true))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, true, true))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, true, false, "default"))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, true, true, "default"))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, false, true, "default"))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, false, false, "yolo"))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, false, false, "auto"))
                .containsExactly("default", "auto", "auto-edit");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, false, false, "default"))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, true, false, "default"))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, false, false, "auto"))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.MCP, false, true, false, "auto-edit"))
                .containsExactly("auto-edit");
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(WorkspaceToolProfiles.EXTERNAL_SHELL, "default"))
                .isTrue();
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(WorkspaceToolProfiles.EXTERNAL_SHELL, "auto-edit"))
                .isTrue();
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(WorkspaceToolProfiles.EXTERNAL_SHELL, "auto"))
                .isTrue();
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(WorkspaceToolProfiles.EXTERNAL_SHELL, "yolo"))
                .isTrue();
        assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(WorkspaceToolProfiles.EXTERNAL_SHELL, "bogus"))
                .isFalse();
        assertThat(WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                WorkspaceToolProfiles.EXTERNAL_SHELL, "yolo")).isTrue();
        assertThat(WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                WorkspaceToolProfiles.EXTERNAL_SHELL, "auto")).isTrue();
        assertThat(WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                WorkspaceToolProfiles.EXTERNAL_SHELL, "default")).isFalse();
        assertThat(WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                WorkspaceToolProfiles.EXTERNAL_SHELL, "auto-edit")).isFalse();
        assertThat(WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                WorkspaceToolProfiles.SHELL, "yolo")).isFalse();

        var error = WorkspaceToolProfiles.unsupportedApprovalMode(
                "The selected approval mode is not available for this Agent.",
                List.of("default", "auto-edit"));
        assertThat(error.getStatus()).isEqualTo(400);
        assertThat(error.getCode()).isEqualTo("unsupported_approval_mode");
        assertThat(error.getDetails()).containsEntry("availableApprovalModes", List.of("default", "auto-edit"));
        assertThat(error.getMessage()).contains("default, auto-edit");
    }

    @Test
    void loopShellRevisionsArePublicShellOnLifecycleV2() {
        assertThat(WorkspaceToolProfiles.isPublicShell(WorkspaceToolProfiles.SHELL_V3)).isTrue();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol(WorkspaceToolProfiles.SHELL_V3)).isEqualTo(2);
        assertThat(WorkspaceToolProfiles.isPublicShell(WorkspaceToolProfiles.SHELL_V4)).isTrue();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol(WorkspaceToolProfiles.SHELL_V4)).isEqualTo(2);
        // The retired shell/2 stays refused by the canonical vocabulary.
        assertThat(WorkspaceToolProfiles.isPublicShell("hosted-workspace-shell/2")).isFalse();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol("hosted-workspace-shell/2")).isEqualTo(0);
    }

    @Test
    void supportsApprovalSelectionAdmitsTopLevelPublishedDefinitionsOnExternalProfiles() {
        var workspace = new ContextBinding("tenant", "ws", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        String digest = "a".repeat(64);
        for (String profile : List.of(WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.EXTERNAL_SHELL)) {
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "agent_published", "1", workspace, profile, digest, 0))).isTrue();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "qwen-code", null, workspace, profile, null, 0))).isTrue();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "agent_published", "1", workspace, profile, digest, 1))).isFalse();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "qwen-code", null, workspace, profile, null, 1))).isFalse();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "agent_published", "1", workspace, profile, null, 0))).isFalse();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "qwen-code", null, workspace, profile, digest, 0))).isFalse();
            assertThat(WorkspaceToolProfiles.supportsApprovalSelection(session(
                    "agent_published", "1", null, profile, digest, 0))).isFalse();
            assertThat(WorkspaceToolProfiles.creationApprovalModes(profile, true, "default", true))
                    .containsExactly("default");
        }
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_FILES, true, true))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_FILES, false, true))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, true, false))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, true, true))
                .containsExactly("default", "auto", "auto-edit", "yolo");
    }

    private static SessionRecord session(String agentId, String revision, ContextBinding workspace,
            String profile, String digest, int publicChildAgentsVersion) {
        return new SessionRecord("tenant", "session", agentId, revision, "Title", "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", profile,
                digest, publicChildAgentsVersion);
    }
}
