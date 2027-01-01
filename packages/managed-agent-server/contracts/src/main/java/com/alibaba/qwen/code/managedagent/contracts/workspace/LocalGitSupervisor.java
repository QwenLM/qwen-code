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

    /** Requires a non-null checkout; failed dispatches close the internal domain before throwing. */
    byte[] read(Path checkout, byte[] request);

    /** Requires a non-null checkout. Caller must close the returned Domain on success, failure or skip. */
    Domain reserve(Path checkout);

    /**
     * Reserves a single-use domain for an offline {@code switchBranch} write that updates
     * {@code /checkout} in addition to {@code /checkout/.git}. Fails closed unless implemented.
     */
    default Domain reserveSwitchBranch(Path checkout) {
        throw new IllegalStateException("Local Git supervision unavailable.");
    }

    interface Domain extends AutoCloseable {
        String id();

        /** First call consumes the domain even on validation failure, and preserves interrupt flag on exit. */
        byte[] dispatch(byte[] request);

        /** No I/O. True only after verified enrollment, tree exit and permanent sealing. */
        boolean sealed();

        /** Best-effort cleanup of an unsealed empty domain; never seals it. */
        @Override
        void close();
    }
}
