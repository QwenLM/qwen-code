package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;

import java.io.IOException;
import java.nio.file.Path;

/** Trusted deployment boundary. Only the single-use domain can open a writable checkout. */
public interface LocalGitSupervisor {
    interface Factory {
        LocalGitSupervisor createGitSupervisor(ManagedAgentSettings settings) throws IOException;
    }

    String hostId();
    String bootId();
    byte[] capabilities();
    byte[] read(Path checkout, byte[] request);
    Domain reserve(Path checkout);

    interface Domain extends AutoCloseable {
        String id();

        /** Preserves the calling thread's interrupt flag if dispatch is interrupted. */
        byte[] dispatch(byte[] request);

        /** No I/O. True only after verified enrollment, tree exit and permanent sealing. */
        boolean sealed();

        @Override
        void close();
    }
}
