package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;

import java.util.Map;

public interface ExternalWorkspaceGit {
    public default Map<String, Object> git(ContextBinding binding, RegisteredExternalStorage storage,
            Map<String, Object> git) {
        throw LocalWorkspaceFiles.unsupported();
    }
}
