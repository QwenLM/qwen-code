package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.time.Duration;
import java.util.Map;
public interface LocalWorkspaceFiles {
    int MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
    Map<String, Object> readFiles(String node, String entry, Map<String, Object> request);
    Map<String, Object> uploadFiles(String node, String entry, Map<String, Object> request);
    enum GitSupport { READ, READ_AND_INSPECT }
    default GitSupport gitSupport(String node, String entry) {
        throw unsupported();
    }
    default boolean supportsGitHubListCache(String node, String entry) {
        return false;
    }
    default boolean supportsGitHubPreview(String node, String entry) {
        return false;
    }
    default Map<String, Object> readGit(String node, String entry, Map<String, Object> request) {
        throw unsupported();
    }
    default Map<String, Object> readGitHub(String node, String entry, Map<String, Object> request, Duration timeout) {
        throw unsupported();
    }
    static RuntimeBrokerException unsupported() {
        return new RuntimeBrokerException(409, "workspace_files_unsupported", "Workspace file access requires an updated CLI.", false);
    }
}
