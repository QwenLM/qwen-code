package com.alibaba.qwen.code.managedagent.persistence;

import java.util.Map;

/** The deterministic text a workflow launch block projects to in message history. */
final class WorkflowLaunchSummary {
    private WorkflowLaunchSummary() {
    }

    static String text(Map<String, Object> block) {
        if (!"workflow_launch".equals(block.get("type"))
                || !(block.get("definition") instanceof Map<?, ?> pin)) {
            return null;
        }
        String id = pin.get("definitionId") instanceof String value ? value : null;
        String digest = pin.get("definitionDigest") instanceof String value ? value : null;
        if (id == null || digest == null
                || !(pin.get("definitionRevision") instanceof Number revision)) {
            return null;
        }
        return "<workflow " + id + "@" + revision.longValue() + " sha256:"
                + digest.substring(0, Math.min(16, digest.length())) + ">";
    }
}
