package com.alibaba.qwen.code.managedagent.contracts.session;

/**
 * The approval mode of a delegated Session, never wider than the delegating
 * Session's: the matrix of the daemon's {@code delegatedApprovalMode}.
 */
public final class DelegatedApprovalMode {
    private DelegatedApprovalMode() {
    }

    /**
     * The mode for a caller in {@code caller} and a destination whose new
     * Sessions start in {@code target}, or null when no mode satisfies both.
     */
    public static String of(String caller, String target) {
        return switch (caller) {
            case "yolo" -> switch (target) {
                case "default", "auto-edit", "auto", "yolo" -> target;
                default -> null;
            };
            case "auto-edit", "auto" -> switch (target) {
                case "default" -> target;
                case "yolo" -> caller;
                default -> caller.equals(target) ? caller : null;
            };
            // Asking for everything is narrower than auto-edit, but a
            // classifier may allow what a person would have been asked about.
            case "default" -> "auto".equals(target) ? null : caller;
            default -> null;
        };
    }
}
