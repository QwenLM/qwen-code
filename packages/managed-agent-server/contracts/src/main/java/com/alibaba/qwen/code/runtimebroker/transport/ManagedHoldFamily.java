package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.util.Map;

/**
 * The hold-row families. A hold row is a ledger row admitted beside a start
 * execution — never dispatched, non-terminal for the physical work's life —
 * and the family names its maintenance protocol kinds: the background Shell
 * rides {@code shell-status}/{@code shell-terminate}, the Monitor watch rides
 * {@code monitor-status}/{@code monitor-stop}, and the user terminal rides
 * {@code terminal-status}/{@code terminal-terminate}. All families hold their
 * Runtime Session identically; only the control kinds differ.
 */
public enum ManagedHoldFamily {
    SHELL("background_v3_process", "shell-status", "shell-terminate"),
    MONITOR("background_v3_monitor", "monitor-status", "monitor-stop"),
    TERMINAL("web_terminal_process", "terminal-status", "terminal-terminate");

    private final String dispatchMode;
    private final String statusKind;
    private final String stopKind;

    ManagedHoldFamily(String dispatchMode, String statusKind,
            String stopKind) {
        this.dispatchMode = dispatchMode;
        this.statusKind = statusKind;
        this.stopKind = stopKind;
    }

    public String dispatchMode() {
        return dispatchMode;
    }

    public String statusKind() {
        return statusKind;
    }

    public String stopKind() {
        return stopKind;
    }

    /** The family a row belongs to, or null for any other dispatch mode. */
    public static ManagedHoldFamily of(ToolExecutionRecord row) {
        return ofDispatchMode(row.getReference().get("dispatchMode"));
    }

    /**
     * The family of the process a tool payload starts and leaves running, or
     * null for a call that ends with its command. It keys on the validated
     * tool name and input, never on the optional caller marker (#13930 R1-23).
     */
    public static ManagedHoldFamily startedBy(Map<String, Object> payload) {
        if (payload == null) {
            return null;
        }
        if ("monitor".equals(payload.get("toolName"))) {
            return MONITOR;
        }
        return "run_shell_command".equals(payload.get("toolName"))
                && payload.get("input") instanceof Map<?, ?> input
                && Boolean.TRUE.equals(input.get("is_background")) ? SHELL : null;
    }

    public static ManagedHoldFamily ofDispatchMode(Object dispatchMode) {
        for (ManagedHoldFamily family : values()) {
            if (family.dispatchMode.equals(dispatchMode)) {
                return family;
            }
        }
        return null;
    }
}
