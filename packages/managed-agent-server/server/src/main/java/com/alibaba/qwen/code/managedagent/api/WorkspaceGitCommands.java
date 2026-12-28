package com.alibaba.qwen.code.managedagent.api;

import java.util.Map;

@FunctionalInterface
public interface WorkspaceGitCommands {
    /**
     * Enforce actor grants and the operation's v1 capability before dispatch. Project worker
     * fields out of the HTTP request (workers reject HTTP-only keys), add the HTTP binding
     * digest target to preview/refs data, and return the complete operation/data envelope.
     */
    Map<String, Object> handle(String tenant, String actor, Map<String, Object> request);
}
