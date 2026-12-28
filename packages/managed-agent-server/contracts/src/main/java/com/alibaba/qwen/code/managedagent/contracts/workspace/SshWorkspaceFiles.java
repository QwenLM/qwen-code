package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;

import java.util.Map;
public interface SshWorkspaceFiles {
    record FileTarget(SshRuntimeNode node, Map<String, Object> request, String qwenVersion) { }
    Map<String, Object> files(ContextBinding binding, Map<String, Object> files);
    default Map<String, Object> files(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> files) {
        return files(binding, files);
    }
    default Map<String, Object> git(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> git) {
        throw LocalWorkspaceFiles.unsupported();
    }
    default Map<String, Object> github(ContextBinding binding, Map<String, Object> github) {
        throw new UnsupportedOperationException("SSH Workspace GitHub access is unavailable.");
    }
    default Map<String, Object> github(ContextBinding binding, Map<String, Object> sessionFileScope, Map<String, Object> github) {
        return github(binding, github);
    }
    FileTarget freezeFiles(ContextBinding binding);
    default FileTarget freezeFiles(ContextBinding binding, Map<String, Object> sessionFileScope) {
        return freezeFiles(binding);
    }
    Map<String, Object> upload(FileTarget target, Map<String, Object> files);
}
