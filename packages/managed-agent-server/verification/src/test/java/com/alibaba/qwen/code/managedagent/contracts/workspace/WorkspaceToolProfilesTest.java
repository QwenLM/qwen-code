package com.alibaba.qwen.code.managedagent.contracts.workspace;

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

    /**
     * The stored-mode gate is narrower than the published choices: only the
     * external Shell lane constrains a mode the Session already holds. External
     * files may hold the live classifier's `auto`, which no profile publishes as
     * a creation choice, so gating every profile here would refuse a Turn the
     * Session was admitted to run.
     */
    @Test
    void theStoredModeGateRefusesOnlyTheExternalShellLane() {
        for (String mode : new String[] {"yolo", "auto"}) {
            assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                    WorkspaceToolProfiles.EXTERNAL_SHELL, mode)).isFalse();
            assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                    WorkspaceToolProfiles.EXTERNAL_FILES, mode)).isTrue();
        }
        for (String mode : new String[] {"default", "auto-edit"}) {
            assertThat(WorkspaceToolProfiles.admitsExternalApprovalMode(
                    WorkspaceToolProfiles.EXTERNAL_SHELL, mode)).isTrue();
        }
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
                WorkspaceToolProfiles.EXTERNAL_SHELL, false, "default", true))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.FILES, false, "auto-edit", false))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.creationApprovalModes(
                WorkspaceToolProfiles.SHELL, true, "auto-edit", true))
                .containsExactly("auto-edit");

        assertThat(WorkspaceToolProfiles.selectableApprovalModes(WorkspaceToolProfiles.EXTERNAL_SHELL, true))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.EXTERNAL_SHELL, true, true, "default"))
                .containsExactly("default", "auto-edit");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, false, "default"))
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, true, "default"))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.SHELL, true, false, "auto"))
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(WorkspaceToolProfiles.sessionApprovalModes(
                WorkspaceToolProfiles.MCP, false, true, "auto-edit"))
                .containsExactly("auto-edit");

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
}
