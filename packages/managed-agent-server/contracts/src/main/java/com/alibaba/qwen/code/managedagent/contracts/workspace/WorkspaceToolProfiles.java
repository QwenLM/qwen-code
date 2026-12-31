package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;

import java.util.List;
import java.util.Map;

public final class WorkspaceToolProfiles {
    public static final String FILES = "hosted-workspace-files/1";
    public static final String EXTERNAL_FILES = "hosted-workspace-external-files/1";
    /**
     * A separate profile from {@link #EXTERNAL_FILES}, never a reinterpretation
     * of it: the files profile stays the exact four-tool set and its admission
     * keeps reading {@link #EXTERNAL_FILES} alone.
     */
    public static final String EXTERNAL_SHELL = "hosted-workspace-external-shell/1";
    public static final String MCP = "hosted-workspace-mcp/1";
    public static final String SHELL = "hosted-workspace-shell/1";
    public static final String CONFINED_SHELL = "hosted-workspace-confined-shell/1";
    /**
     * Self-paced /loop revision: `shell/1` plus loop_wakeup and the cron
     * union. `shell/2` was retired by the unified Shell lifecycle (#15330)
     * and is deliberately not reused.
     */
    public static final String SHELL_V3 = "hosted-workspace-shell/3";
    /**
     * Fixed-interval /loop revision: `shell/3` plus cron_create. `shell/2`
     * stays retired (#15330) and is deliberately not reused.
     */
    public static final String SHELL_V4 = "hosted-workspace-shell/4";
    /** #15076: `files/3` adds `todo_write`; enabling it is a rollout decision. */
    public static final String FILES_V3 = "hosted-workspace-files/3";
    /** Fixed-interval /loop: `files/3` plus the cron trio, no loop_wakeup. */
    public static final String FILES_V4 = "hosted-workspace-files/4";
    public static final String INTERNAL_TEAM_LEAD = "hosted-workspace-team-lead/1";
    /** Fixed-interval /loop: `team-lead/1` plus the cron trio, no loop_wakeup. */
    public static final String INTERNAL_TEAM_LEAD_V2 = "hosted-workspace-team-lead/2";
    /**
     * The profile of a child bound to a snapshot child Workspace (#13753 I3):
     * `read_file` and `glob` only, so the child cannot write.
     */
    public static final String READ = "hosted-workspace-read/1";

    private WorkspaceToolProfiles() {
    }

    public static boolean isPublicShell(String profile) {
        return SHELL.equals(profile) || SHELL_V3.equals(profile)
                || SHELL_V4.equals(profile);
    }

    public static boolean hasForegroundShell(String profile) {
        return isPublicShell(profile) || CONFINED_SHELL.equals(profile);
    }

    public static boolean isFiles(String profile) {
        return FILES.equals(profile) || FILES_V3.equals(profile)
                || FILES_V4.equals(profile) || EXTERNAL_FILES.equals(profile);
    }

    /** The external profiles: registered storage, one worker per Session. */
    public static boolean isExternal(String profile) {
        return EXTERNAL_FILES.equals(profile) || EXTERNAL_SHELL.equals(profile);
    }

    /**
     * The profiles whose Shell declarations come from the external lane rather
     * than the local-process Shell family. Public Shell admission
     * ({@link #isPublicShell}) deliberately excludes it: this profile has its
     * own capability digest, its own publication consumer and foreground-only
     * admission, so it must not inherit the local Shell lane's background,
     * monitor or cron surface.
     */
    public static boolean isExternalShell(String profile) {
        return EXTERNAL_SHELL.equals(profile);
    }

    /** The internal team-lead lanes, never selectable by a public definition. */
    public static boolean isInternalTeamLead(String profile) {
        return INTERNAL_TEAM_LEAD.equals(profile) || INTERNAL_TEAM_LEAD_V2.equals(profile);
    }

    public static boolean isShellOrMcp(String profile) {
        return profile != null && (profile.startsWith("hosted-workspace-shell/")
                || profile.startsWith("hosted-workspace-mcp/"));
    }

    public static int lifecycleProtocol(String profile) {
        // D3: ordinary files closes on the unified v2; the external profiles
        // keep v1 (their Runtime does not support the v2 resource phase, and
        // the external lane is negotiated on protocol 1).
        if (EXTERNAL_FILES.equals(profile) || EXTERNAL_SHELL.equals(profile)) {
            return 1;
        }
        if (FILES.equals(profile) || SHELL.equals(profile) || SHELL_V3.equals(profile)
                || SHELL_V4.equals(profile) || CONFINED_SHELL.equals(profile) || MCP.equals(profile)) {
            return 2;
        }
        return 0;
    }

    public static boolean lifecycleProtocol(int version) {
        return version == 1 || version == 2;
    }

    public static boolean supportsApprovalMode(String mode) {
        return "default".equals(mode) || "auto".equals(mode) || "auto-edit".equals(mode) || "yolo".equals(mode);
    }

    public static boolean hasAgentIdentity(String agentId, String definitionDigest) {
        return "qwen-code".equals(agentId) ? definitionDigest == null : agentId != null && definitionDigest != null;
    }

    public static boolean supportsApprovalSelection(StoreModels.SessionRecord session) {
        return session.workspace() != null
                && hasAgentIdentity(session.agentId(), session.agentDefinitionDigest())
                && (isExternal(session.toolProfile())
                        ? session.publicChildAgentsVersion() == 0
                        : FILES.equals(session.toolProfile()) || FILES_V3.equals(session.toolProfile())
                                || FILES_V4.equals(session.toolProfile())
                        || isPublicShell(session.toolProfile()));
    }

    public static boolean requiresApproval(String mode) {
        return "default".equals(mode) || "auto".equals(mode) || "auto-edit".equals(mode);
    }

    /**
     * Whether an external foreground Shell Session holding this mode requires
     * Harness {@code external-shell-approval-selection/1} support.
     */
    public static boolean requiresExternalShellApprovalSelection(String profile, String mode) {
        return isExternalShell(profile) && ("yolo".equals(mode) || "auto".equals(mode));
    }

    /**
     * The baseline approval modes a profile may publish without Harness
     * per-session approval-selection negotiation. Public and external Shell
     * profiles default to asking modes ({@code default}, {@code auto-edit}) for
     * deployment defaults and older Harness generations; file profiles keep
     * every creation mode.
     */
    public static List<String> approvalModes(String profile) {
        return isPublicShell(profile) || isExternalShell(profile)
                ? List.of("default", "auto-edit")
                : List.of("default", "auto-edit", "yolo");
    }

    /**
     * The approval modes a new Workspace Session may select at creation.
     *
     * <p>Pinned AgentDefinitions expose only their compiled
     * {@code permission_policy.approval_mode}; creation cannot override it.
     * Built-in public Shell sessions admit {@code yolo} when Harness
     * {@code approval-selection/1} is active; built-in external foreground
     * Shell sessions admit {@code yolo} when Harness
     * {@code external-shell-approval-selection/1} is active.
     */
    public static List<String> creationApprovalModes(String profile, boolean pinnedDefinition,
            String compiledApprovalMode, boolean approvalSelectionSupported) {
        if (pinnedDefinition) {
            return compiledApprovalMode == null ? List.of() : List.of(compiledApprovalMode);
        }
        if (approvalSelectionSupported && (isPublicShell(profile) || isExternalShell(profile))) {
            return List.of("default", "auto-edit", "yolo");
        }
        return approvalModes(profile);
    }

    /**
     * The approval modes an eligible existing Workspace Session may switch to.
     * When {@code externalShellFullApprovalSupported} is {@code false},
     * external foreground Shell falls back to asking modes ({@code default},
     * {@code auto-edit}) for older Harness generations.
     */
    public static List<String> selectableApprovalModes(String profile, boolean autoSupported) {
        return selectableApprovalModes(profile, autoSupported, false);
    }

    /**
     * The approval modes an eligible existing Workspace Session may switch to,
     * gated by Harness {@code auto-approval/1} and, for external foreground
     * Shell, {@code external-shell-approval-selection/1}.
     */
    public static List<String> selectableApprovalModes(String profile, boolean autoSupported,
            boolean externalShellFullApprovalSupported) {
        if (isExternalShell(profile) && !externalShellFullApprovalSupported) {
            return approvalModes(profile);
        }
        return autoSupported
                ? List.of("default", "auto", "auto-edit", "yolo")
                : List.of("default", "auto-edit", "yolo");
    }

    /**
     * The approval modes published by existing-Session readback
     * ({@code session-approval/query} and ACP config options). When approval
     * changes are unsupported, only the Session's current mode is reported.
     * Otherwise consults {@link #selectableApprovalModes(String, boolean, boolean)}
     * and keeps an already-selected mode listed even after the Harness drops
     * {@code auto-approval/1} or {@code external-shell-approval-selection/1}:
     * the WebShell approval contract requires the effective mode to be one of
     * the available modes, while a change back to a withdrawn mode is still
     * refused with the mutation-eligible list.
     */
    public static List<String> sessionApprovalModes(String profile, boolean supported,
            boolean autoSupported, String currentMode) {
        return sessionApprovalModes(profile, supported, autoSupported, false, currentMode);
    }

    public static List<String> sessionApprovalModes(String profile, boolean supported,
            boolean autoSupported, boolean externalShellFullApprovalSupported, String currentMode) {
        if (!supported) {
            return currentMode == null ? List.of() : List.of(currentMode);
        }
        if (isExternalShell(profile) && !externalShellFullApprovalSupported) {
            List<String> modes = approvalModes(profile);
            if (currentMode == null || modes.contains(currentMode)) {
                return modes;
            }
            return switch (currentMode) {
                case "auto" -> List.of("default", "auto", "auto-edit");
                case "yolo" -> List.of("default", "auto-edit", "yolo");
                default -> modes;
            };
        }
        return selectableApprovalModes(profile, autoSupported || "auto".equals(currentMode), true);
    }

    /**
     * Builds the {@code 400 unsupported_approval_mode} refusal carrying the
     * profile's supported modes in both the error message and the structured
     * {@code availableApprovalModes} detail field.
     */
    public static ManagedAgentException unsupportedApprovalMode(String message, List<String> available) {
        List<String> modes = available == null ? List.of() : List.copyOf(available);
        String detail = modes.isEmpty() ? message
                : message + " Supported modes: " + String.join(", ", modes) + ".";
        return new ManagedAgentException(400, "unsupported_approval_mode", detail,
                Map.of("availableApprovalModes", modes));
    }

    /**
     * Whether an external profile that already holds this mode may keep it.
     * Both external files and external foreground Shell admit all supported
     * execution approval modes ({@code default}, {@code auto}, {@code auto-edit},
     * {@code yolo}); Harness capability enforcement for non-asking modes on
     * external Shell happens at dispatch and capability verification.
     */
    public static boolean admitsExternalApprovalMode(String profile, String mode) {
        return !isExternalShell(profile) || supportsApprovalMode(mode);
    }
}
