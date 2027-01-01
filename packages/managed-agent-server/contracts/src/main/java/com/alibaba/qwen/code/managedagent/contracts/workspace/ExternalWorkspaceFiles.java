package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;

import java.util.Map;

public interface ExternalWorkspaceFiles {
    public Map<String, Object> readFiles(ContextBinding binding, RegisteredExternalStorage storage,
            Map<String, Object> files);
}
