package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;

import java.io.IOException;
import java.nio.file.Path;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;

public interface LocalGitCloneSupervisor {
    interface Factory {
        LocalGitCloneSupervisor createCloneSupervisor(ManagedAgentSettings settings) throws IOException;
    }

    boolean available();
    String hostId();
    String bootId();
    Domain reserve(Path root);

    interface Domain extends AutoCloseable {
        String id();
        byte[] dispatch(byte[] request, IntConsumer progress, BooleanSupplier cancelled);
        boolean sealed();

        @Override
        void close();
    }
}
