package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;

public interface ExternalRuntimeSupport {
    public ExternalRuntimeClient createClient(ManagedAgentSettings settings);
}
